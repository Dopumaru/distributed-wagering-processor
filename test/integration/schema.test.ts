import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { newId } from '../../src/domain/ids';
import { migrate } from '../../src/infrastructure/persistence/migrate';
import {
  TEST_DATABASE_URL,
  type TestApp,
  createWallet,
  db,
  ensureMigrated,
  startApp,
  submit,
  wagerBody,
} from '../support/harness';

/** Cada tentativa de adulteração roda na própria transação e precisa ser recusada pelo próprio banco. */
async function expectRefused(work: (tx: typeof db) => Promise<unknown>, pattern: RegExp) {
  let error: unknown;
  try {
    await db.begin(async (tx) => {
      await work(tx as unknown as typeof db);
    });
  } catch (e) {
    error = e;
  }
  expect(error).toBeDefined();
  expect(String((error as Error).message)).toMatch(pattern);
}

describe('migrations', () => {
  test('são reversíveis: down até zero e up de novo', async () => {
    await ensureMigrated();
    await migrate(TEST_DATABASE_URL, 'down');
    const [{ n: afterDown }] = await db`
      SELECT COUNT(*)::int AS n FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name IN ('wallets', 'wager_transactions', 'wallet_ledger_entries', 'inbox_messages', 'outbox_messages')`;
    expect(afterDown).toBe(0);
    await migrate(TEST_DATABASE_URL, 'up');
    const [{ n: afterUp }] = await db`
      SELECT COUNT(*)::int AS n FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name IN ('wallets', 'wager_transactions', 'wallet_ledger_entries', 'inbox_messages', 'outbox_messages')`;
    expect(afterUp).toBe(5);
  });
});

describe('constraints do banco (garantidas no schema, não só no código)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startApp();
  });
  afterAll(() => t.close());

  async function walletWithBet() {
    const wallet = await createWallet(t.url, '100.00');
    const bet = wagerBody(wallet, { money: { amount: '40.00', currency: 'BRL' } });
    const res = await submit(t.url, bet);
    expect(res.status).toBe(200);
    return { wallet, transactionId: res.body.transactionId as string };
  }

  test('o saldo não pode ser negativo', async () => {
    const { wallet } = await walletWithBet();
    await expectRefused((tx) => tx`UPDATE wallets SET balance = -1 WHERE id = ${wallet.id}`, /check constraint/);
  });

  test('uma wallet por player e moeda', async () => {
    const { wallet } = await walletWithBet();
    await expectRefused(
      (tx) => tx`INSERT INTO wallets VALUES (${newId()}, ${wallet.playerId}, 'BRL', 0, 1, now(), now())`,
      /wallets_player_currency_uq/,
    );
  });

  test('o ledger é append-only: sem UPDATE, DELETE ou TRUNCATE', async () => {
    const { transactionId } = await walletWithBet();
    await expectRefused((tx) => tx`UPDATE wallet_ledger_entries SET amount = 1 WHERE transaction_id = ${transactionId}`, /imutáveis/);
    await expectRefused((tx) => tx`DELETE FROM wallet_ledger_entries WHERE transaction_id = ${transactionId}`, /imutáveis/);
    await expectRefused((tx) => tx`TRUNCATE wallet_ledger_entries CASCADE`, /imutáveis/);
  });

  test('a aritmética do lançamento é verificada', async () => {
    const { wallet, transactionId } = await walletWithBet();
    await expectRefused(
      (tx) => tx`INSERT INTO wallet_ledger_entries VALUES
        (${newId()}, ${wallet.id}, ${transactionId}, 99, 'DEBIT', 10, 'BRL', 60, 55, now())`,
      /ledger_arithmetic/,
    );
  });

  test('no máximo um lançamento por transação por wallet', async () => {
    const { wallet, transactionId } = await walletWithBet();
    await expectRefused(
      (tx) => tx`INSERT INTO wallet_ledger_entries VALUES
        (${newId()}, ${wallet.id}, ${transactionId}, 3, 'DEBIT', 40, 'BRL', 60, 20, now())`,
      /ledger_one_entry_per_transaction_uq/,
    );
  });

  test('transações terminais são congeladas e nunca apagadas', async () => {
    const { transactionId } = await walletWithBet();
    await expectRefused(
      (tx) => tx`UPDATE wager_transactions SET status = 'REJECTED', failure_code = 'X' WHERE id = ${transactionId}`,
      /status terminal/,
    );
    await expectRefused((tx) => tx`DELETE FROM wager_transactions WHERE id = ${transactionId}`, /imutáveis/);
  });

  test('idempotency key e id de transação do provedor são únicos', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const body = wagerBody(wallet);
    await submit(t.url, body);
    const [row] = await db`SELECT * FROM wager_transactions WHERE external_transaction_id = ${body.externalTransactionId}`;
    await expectRefused(
      (tx) => tx`INSERT INTO wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
          correlation_id, wallet_id, player_id, round_id, game_id, kind, amount, currency, status, failure_code,
          result_balance, created_at, updated_at, processed_at)
        VALUES (${newId()}, 'other', 'other', ${row.idempotency_key}, ${row.payload_hash}, 'c', ${wallet.id},
          ${wallet.playerId}, 'r', 'g', 'LOSS', 0, 'BRL', 'REJECTED', 'X', 0, now(), now(), now())`,
      /wager_tx_idempotency_key_uq/,
    );
  });

  test('uma referência só pode ser revertida uma vez (índice único parcial)', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const bet = wagerBody(wallet);
    await submit(t.url, bet);
    const refund = wagerBody(wallet, { kind: 'REFUND', referenceExternalTransactionId: bet.externalTransactionId });
    expect((await submit(t.url, refund)).status).toBe(200);
    const [row] = await db`SELECT reference_transaction_id FROM wager_transactions WHERE external_transaction_id = ${refund.externalTransactionId}`;
    await expectRefused(
      (tx) => tx`INSERT INTO wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
          correlation_id, wallet_id, player_id, round_id, game_id, kind, amount, currency,
          reference_external_transaction_id, reference_transaction_id, status, result_balance, created_at, updated_at, processed_at)
        VALUES (${newId()}, 'provider-a', ${newId()}, ${newId()}, ${'0'.repeat(64)}, 'c', ${wallet.id},
          ${wallet.playerId}, 'round-1', 'g', 'ROLLBACK', 10, 'BRL', ${bet.externalTransactionId},
          ${row.reference_transaction_id}, 'PROCESSED', 100, now(), now(), now())`,
      /wager_tx_single_reversal_uq/,
    );
  });

  test('o lançamento deve estar na moeda da wallet (FK composta)', async () => {
    const { wallet } = await walletWithBet();
    await expectRefused(async (tx) => {
      await tx`SET CONSTRAINTS ledger_wallet_currency_fk IMMEDIATE`;
      await tx`INSERT INTO wallet_ledger_entries VALUES
        (${newId()}, ${wallet.id}, ${newId()}, 3, 'CREDIT', 1, 'USD', 60, 61, now())`;
    }, /ledger_wallet_currency_fk/);
  });
});
