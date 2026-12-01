import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { InfrastructureUnavailableError } from '../../src/application/errors';
import { WageringService } from '../../src/application/wagering.service';
import { newId } from '../../src/domain/ids';
import {
  type TestApp,
  createWallet,
  db,
  drainQueue,
  expectWalletConsistent,
  get,
  queueDepth,
  sendMessage,
  startApp,
  testEnv,
  wagerBody,
  wagerMessage,
  waitFor,
} from '../support/harness';

let t: TestApp;
beforeAll(async () => {
  t = await startApp(
    testEnv({ SQS_MAX_ATTEMPTS: '3', SQS_RETRY_BASE_DELAY_SECONDS: '1', SQS_VISIBILITY_TIMEOUT_SECONDS: '5' }),
  );
});
afterAll(() => t.close());

async function transactionByExternalId(externalId: string) {
  return get(t.url, `/providers/provider-a/wagering/transactions/${externalId}`);
}

const drained = () => waitFor(() => queueDepth(t.sqs, 'wager'), (n) => n === 0);

describe('consumidor SQS', () => {
  test('processa a mensagem pelo mesmo caso de uso do HTTP e faz ack após o commit', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const data = wagerBody(wallet, { money: { amount: '25.00', currency: 'BRL' } });
    await sendMessage(t.sqs, wagerMessage(data), wallet.id);

    const tx = await waitFor(() => transactionByExternalId(data.externalTransactionId), (r) => r.status === 200);
    expect(tx.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '75.00' } });
    await drained();
    const [inbox] = await db`SELECT processed_at FROM inbox_messages WHERE consumer_name = 'wager-transactions-consumer' AND payload_hash IS NOT NULL ORDER BY received_at DESC LIMIT 1`;
    expect(inbox.processed_at).not.toBeNull();
  });

  test('reentrega da mesma mensagem (mesmo messageId) não tem segundo efeito', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const message = wagerMessage(wagerBody(wallet, { money: { amount: '30.00', currency: 'BRL' } }));
    for (let i = 0; i < 5; i++) await sendMessage(t.sqs, message, wallet.id);
    await waitFor(() => transactionByExternalId(message.data.externalTransactionId), (r) => r.status === 200);
    await drained();

    const [{ n }] = await db`SELECT COUNT(*)::int AS n FROM inbox_messages WHERE message_id = ${message.messageId}`;
    expect(n).toBe(1);
    expect((await get(t.url, `/wallets/${wallet.id}`)).body.balance.amount).toBe('70.00');
    expect((await expectWalletConsistent(wallet.id)).entries).toBe(2);
  });

  test('outra mensagem com a mesma idempotency key é replay idempotente', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const data = wagerBody(wallet, { money: { amount: '30.00', currency: 'BRL' } });
    await sendMessage(t.sqs, wagerMessage(data), wallet.id);
    await sendMessage(t.sqs, wagerMessage(data), wallet.id);
    await waitFor(() => transactionByExternalId(data.externalTransactionId), (r) => r.status === 200);
    await drained();
    expect((await get(t.url, `/wallets/${wallet.id}`)).body.balance.amount).toBe('70.00');
  });

  test('rejeição de negócio é terminal: ack, sem retry', async () => {
    const wallet = await createWallet(t.url, '10.00');
    const data = wagerBody(wallet, { money: { amount: '30.00', currency: 'BRL' } });
    await sendMessage(t.sqs, wagerMessage(data), wallet.id);
    const tx = await waitFor(() => transactionByExternalId(data.externalTransactionId), (r) => r.status === 200);
    expect(tx.body).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' });
    await drained();
  });

  test('mensagens malformadas vão direto para a DLQ', async () => {
    await sendMessage(t.sqs, 'isto não é json', 'bad');
    await sendMessage(t.sqs, { ...wagerMessage(wagerBody({ id: newId(), playerId: newId() })), type: 'Unknown' }, 'bad');
    await drained();
    const dead = await waitFor(() => drainQueue(t.sqs, 'dlq'), (m) => m.length >= 2);
    expect(dead.map((m) => m.attributes.reason)).toEqual(['invalid_message', 'invalid_message']);
  });

  test('falhas transitórias são retentadas com backoff e depois aplicadas exatamente uma vez', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const data = wagerBody(wallet, { money: { amount: '10.00', currency: 'BRL' } });
    const svc = t.app.get(WageringService);
    const spy = spyOn(svc, 'submit')
      .mockRejectedValueOnce(new InfrastructureUnavailableError('banco de dados indisponível'))
      .mockRejectedValueOnce(new InfrastructureUnavailableError('banco de dados indisponível'));
    try {
      await sendMessage(t.sqs, wagerMessage(data), wallet.id);
      const tx = await waitFor(() => transactionByExternalId(data.externalTransactionId), (r) => r.status === 200, 30_000);
      expect(tx.body.status).toBe('PROCESSED');
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
    await drained();
    expect((await get(t.url, `/wallets/${wallet.id}`)).body.balance.amount).toBe('90.00');
  });

  test('após o máximo de tentativas a transação é registrada como FAILED e a mensagem vai para a DLQ', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const data = wagerBody(wallet);
    const svc = t.app.get(WageringService);
    const spy = spyOn(svc, 'submit').mockRejectedValue(new InfrastructureUnavailableError('banco de dados indisponível'));
    try {
      await sendMessage(t.sqs, wagerMessage(data), wallet.id);
      const tx = await waitFor(() => transactionByExternalId(data.externalTransactionId), (r) => r.status === 200, 40_000);
      expect(tx.body).toMatchObject({ status: 'FAILED', failureCode: 'PROCESSING_FAILED' });
    } finally {
      spy.mockRestore();
    }
    const dead = await waitFor(() => drainQueue(t.sqs, 'dlq'), (m) => m.length >= 1);
    expect(dead[0]?.attributes.reason).toBe('max_attempts_exceeded');
    expect((await get(t.url, `/wallets/${wallet.id}`)).body.balance.amount).toBe('100.00');
    await expectWalletConsistent(wallet.id);
  });
});

describe('desligamento gracioso', () => {
  test('SIGTERM deixa a mensagem em andamento terminar e fazer ack antes de o processo parar', async () => {
    const app = await startApp(testEnv({ SQS_WAIT_TIME_SECONDS: '1' }));
    const wallet = await createWallet(app.url, '100.00');
    const svc = app.app.get(WageringService);
    const real = svc.submit.bind(svc);
    let started = false;
    const spy = spyOn(svc, 'submit').mockImplementation(async (cmd, ctx) => {
      started = true;
      await Bun.sleep(1_500); // mensagem lenta em andamento
      return real(cmd, ctx);
    });
    const data = wagerBody(wallet);
    await sendMessage(app.sqs, wagerMessage(data), wallet.id);
    await waitFor(async () => started, (s) => s);

    await app.close(); // o que enableShutdownHooks() executa no SIGTERM
    spy.mockRestore();

    const [row] = await db`SELECT status FROM wager_transactions WHERE external_transaction_id = ${data.externalTransactionId}`;
    expect(row.status).toBe('PROCESSED');
    expect(await queueDepth(t.sqs.queueUrls.wager === app.sqs.queueUrls.wager ? t.sqs : app.sqs, 'wager')).toBe(0);
  });
});
