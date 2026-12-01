import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { AppConfig } from '../../src/config';
import { SqsGateway } from '../../src/infrastructure/sqs/sqs.gateway';
import {
  type Instance,
  createWallet,
  db,
  ensureMigrated,
  expectWalletConsistent,
  get,
  post,
  queueDepth,
  sendMessage,
  spawnInstance,
  submit,
  testEnv,
  wagerBody,
  wagerMessage,
  waitFor,
} from '../support/harness';

/** Processos separados do sistema operacional compartilhando o mesmo PostgreSQL e as mesmas filas SQS. */
describe('múltiplas instâncias (processos reais)', () => {
  let env: Record<string, string>;
  let sqs: SqsGateway;
  const running: Instance[] = [];

  beforeAll(async () => {
    await ensureMigrated();
    env = testEnv({ LOG_LEVEL: 'error', SQS_VISIBILITY_TIMEOUT_SECONDS: '3' });
    sqs = new SqsGateway(AppConfig.fromEnv(env));
    await sqs.onModuleInit();
  });

  afterAll(async () => {
    await Promise.all(running.map((i) => i.kill()));
  });

  async function spawn(extra: Record<string, string> = {}): Promise<Instance> {
    const instance = await spawnInstance({ ...env, ...extra });
    running.push(instance);
    return instance;
  }

  async function stop(instance: Instance): Promise<void> {
    await instance.kill();
    running.splice(running.indexOf(instance), 1);
  }

  const outboxPendingFor = async (walletIds: string[]) => {
    const [{ n }] = await db`
      SELECT COUNT(*)::int AS n FROM outbox_messages
       WHERE published_at IS NULL AND payload->'data'->>'walletId' IN ${db(walletIds)}`;
    return n;
  };

  test('três instâncias disputando a mesma hot wallet por HTTP mantêm todos os invariantes', async () => {
    const instances = await Promise.all([spawn(), spawn(), spawn()]);
    const wallet = await createWallet(instances[0]!.url, '100.00');
    const bets = Array.from({ length: 30 }, () => wagerBody(wallet, { money: { amount: '30.00', currency: 'BRL' } }));
    // cada aposta é enviada às três instâncias ao mesmo tempo
    const results = await Promise.all(bets.flatMap((bet) => instances.map((i) => submit(i.url, bet))));

    expect(results.every((r) => r.status === 200 || r.status === 422)).toBe(true);
    const processed = new Set(results.filter((r) => r.body.status === 'PROCESSED').map((r) => r.body.transactionId));
    expect(processed.size).toBe(3); // 100 -> 70 -> 40 -> 10
    expect((await expectWalletConsistent(wallet.id)).balance).toBe('10.00');
    const [{ n }] = await db`SELECT COUNT(*)::int AS n FROM wager_transactions WHERE wallet_id = ${wallet.id} AND kind = 'BET'`;
    expect(n).toBe(30);
  });

  test('worker morto depois do commit e antes do ack: a reentrega não tem segundo efeito', async () => {
    const helper = running[0]!;
    const wallet = await createWallet(helper.url, '100.00');
    // para os consumidores normais, para que só o defeituoso receba a mensagem
    while (running.length) await stop(running[0]!);

    const faulty = await spawn({ FAULT_INJECTION: 'crash-before-ack' });
    const message = wagerMessage(wagerBody(wallet, { money: { amount: '25.00', currency: 'BRL' } }));
    await sendMessage(sqs, message, wallet.id);
    const exitCode = await faulty.proc.exited;
    running.splice(running.indexOf(faulty), 1);
    expect(exitCode).toBe(137);

    // o commit aconteceu, o ack não
    const [row] = await db`SELECT id, status FROM wager_transactions WHERE external_transaction_id = ${message.data.externalTransactionId}`;
    expect(row.status).toBe('PROCESSED');
    expect(await queueDepth(sqs, 'wager')).toBe(1);

    const healthy = await spawn();
    await waitFor(() => queueDepth(sqs, 'wager'), (n) => n === 0, 30_000);
    const [{ entries }] = await db`SELECT COUNT(*)::int AS entries FROM wallet_ledger_entries WHERE transaction_id = ${row.id}`;
    expect(entries).toBe(1);
    expect((await get(healthy.url, `/wallets/${wallet.id}`)).body.balance.amount).toBe('75.00');
    await expectWalletConsistent(wallet.id);
  });

  test('reinício no meio de uma rajada: cada mensagem é aplicada exatamente uma vez e tudo reconcilia', async () => {
    while (running.length < 3) await spawn();
    const wallets = await Promise.all(Array.from({ length: 10 }, () => createWallet(running[0]!.url, '500.00')));

    const messages = wallets.flatMap((wallet) =>
      Array.from({ length: 15 }, (_, i) =>
        wagerMessage(wagerBody(wallet, { kind: i % 5 === 0 ? 'WIN' : 'BET', money: { amount: '4.00', currency: 'BRL' } })),
      ),
    );
    const sending = Promise.all(messages.map((m) => sendMessage(sqs, m, m.data.walletId as string)));
    // também duplica um terço delas, como faria um broker at-least-once
    const duplicates = Promise.all(messages.filter((_, i) => i % 3 === 0).map((m) => sendMessage(sqs, m, m.data.walletId as string)));

    await Bun.sleep(300);
    await stop(running[0]!); // kill forçado no meio da rajada
    await Promise.all([sending, duplicates]);
    await spawn(); // a substituta sobe

    await waitFor(() => queueDepth(sqs, 'wager'), (n) => n === 0, 60_000);
    const walletIds = wallets.map((w) => w.id);
    await waitFor(() => outboxPendingFor(walletIds), (n) => n === 0, 30_000);

    const externalIds = messages.map((m) => m.data.externalTransactionId);
    const [{ n }] = await db`SELECT COUNT(*)::int AS n FROM wager_transactions WHERE external_transaction_id IN ${db(externalIds)}`;
    expect(n).toBe(messages.length);
    for (const wallet of wallets) {
      const { balance } = await expectWalletConsistent(wallet.id);
      expect(balance).toBe('464.00'); // 500 - 12 x 4 + 3 x 4
      const rec = await post(running[0]!.url, `/wallets/${wallet.id}/reconciliation`, {});
      expect(rec.body.consistent).toBe(true);
    }
  });
});
