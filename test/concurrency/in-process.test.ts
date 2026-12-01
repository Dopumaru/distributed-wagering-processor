import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  type TestApp,
  createWallet,
  db,
  expectWalletConsistent,
  get,
  ledgerEntriesFor,
  startApp,
  submit,
  testEnv,
  wagerBody,
  waitFor,
} from '../support/harness';

let t: TestApp;
beforeAll(async () => {
  t = await startApp(testEnv({ DB_POOL_MAX: '20', REFERENCE_BASE_DELAY_MS: '100', REFERENCE_MAX_DELAY_MS: '200' }));
});
afterAll(() => t.close());

describe('concorrência (requisições paralelas reais contra o PostgreSQL)', () => {
  test('a mesma BET enviada 50 vezes em paralelo debita exatamente uma vez', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const bet = wagerBody(wallet, { money: { amount: '25.00', currency: 'BRL' } });
    const responses = await Promise.all(Array.from({ length: 50 }, () => submit(t.url, bet)));

    expect(responses.every((r) => r.status === 200)).toBe(true);
    const ids = new Set(responses.map((r) => r.body.transactionId));
    expect(ids.size).toBe(1);
    expect(responses.filter((r) => !r.body.idempotentReplay)).toHaveLength(1);
    expect(responses.every((r) => r.body.balance.amount === '75.00')).toBe(true);
    expect(await ledgerEntriesFor([...ids][0])).toBe(1);
    expect((await expectWalletConsistent(wallet.id)).balance).toBe('75.00');
  });

  test('seção 8: saldo 100.00 e duas BETs simultâneas de 80.00 (repetido em 20 wallets)', async () => {
    for (let round = 0; round < 20; round++) {
      const wallet = await createWallet(t.url, '100.00');
      const bets = [0, 1].map(() => wagerBody(wallet, { money: { amount: '80.00', currency: 'BRL' } }));
      const [a, b] = await Promise.all(bets.map((bet) => submit(t.url, bet)));
      const statuses = [a!.body.status, b!.body.status].sort();
      expect(statuses).toEqual(['PROCESSED', 'REJECTED']);
      expect([a!.body.failureCode, b!.body.failureCode]).toContain('INSUFFICIENT_FUNDS');

      const [{ debits }] = await db`
        SELECT COUNT(*)::int AS debits FROM wallet_ledger_entries WHERE wallet_id = ${wallet.id} AND direction = 'DEBIT'`;
      expect(debits).toBe(1);
      expect((await expectWalletConsistent(wallet.id)).balance).toBe('20.00');

      // reenviar as duas não muda nada
      const retries = await Promise.all(bets.map((bet) => submit(t.url, bet)));
      expect(retries.every((r) => r.body.idempotentReplay)).toBe(true);
      expect((await expectWalletConsistent(wallet.id)).balance).toBe('20.00');
    }
  });

  test('hot wallet com operações concorrentes mistas nunca fica negativa e bate com o ledger', async () => {
    const wallet = await createWallet(t.url, '50.00');
    const ops = Array.from({ length: 60 }, (_, i) =>
      wagerBody(wallet, {
        kind: i % 3 === 0 ? 'WIN' : 'BET',
        money: { amount: i % 3 === 0 ? '5.00' : '7.00', currency: 'BRL' },
      }),
    );
    const results = await Promise.all(ops.map((op) => submit(t.url, op)));
    expect(results.every((r) => r.status === 200 || r.status === 422)).toBe(true);

    const processed = results.filter((r) => r.body.status === 'PROCESSED');
    const expected = ops.reduce((sum, op, i) => {
      if (results[i]!.body.status !== 'PROCESSED') return sum;
      return op.kind === 'WIN' ? sum + 500 : sum - 700;
    }, 5000);
    const { balance, entries } = await expectWalletConsistent(wallet.id);
    expect(balance).toBe((expected / 100).toFixed(2));
    expect(entries).toBe(processed.length + 1);
    expect(Number(balance)).toBeGreaterThanOrEqual(0);
  });

  test('wallets diferentes são processadas em paralelo sem interferência', async () => {
    const wallets = await Promise.all(Array.from({ length: 20 }, () => createWallet(t.url, '100.00')));
    const started = Date.now();
    await Promise.all(
      wallets.flatMap((wallet) =>
        Array.from({ length: 10 }, () => submit(t.url, wagerBody(wallet, { money: { amount: '3.00', currency: 'BRL' } }))),
      ),
    );
    const elapsed = Date.now() - started;
    for (const wallet of wallets) {
      expect((await expectWalletConsistent(wallet.id)).balance).toBe('70.00');
    }
    expect(elapsed).toBeLessThan(20_000);
  });

  test('ROLLBACK e REFUND disputando com a referência convergem para o saldo correto', async () => {
    for (let round = 0; round < 10; round++) {
      const wallet = await createWallet(t.url, '100.00');
      const bet = wagerBody(wallet, { money: { amount: '40.00', currency: 'BRL' } });
      const refund = wagerBody(wallet, { kind: 'REFUND', money: bet.money, referenceExternalTransactionId: bet.externalTransactionId });
      const rollback = wagerBody(wallet, { kind: 'ROLLBACK', money: bet.money, referenceExternalTransactionId: bet.externalTransactionId });
      const [, r1, r2] = await Promise.all([submit(t.url, bet), submit(t.url, refund), submit(t.url, rollback)]);

      const final = await waitFor(
        () => Promise.all([r1!, r2!].map((r) => get(t.url, `/wagering/transactions/${r.body.transactionId}`))),
        (rs) => rs.every((r) => ['PROCESSED', 'REJECTED'].includes(r.body.status)),
      );
      // exatamente uma reversão vence, a outra recebe REFERENCE_ALREADY_REVERSED
      expect(final.map((r) => r.body.status).sort()).toEqual(['PROCESSED', 'REJECTED']);
      expect(final.find((r) => r.body.status === 'REJECTED')!.body.failureCode).toBe('REFERENCE_ALREADY_REVERSED');
      expect((await expectWalletConsistent(wallet.id)).balance).toBe('100.00');
    }
  });
});
