import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { UnitOfWork, type WageringStore } from '../../src/application/ports';
import { WageringService } from '../../src/application/wagering.service';
import {
  type TestApp,
  createWallet,
  db,
  expectWalletConsistent,
  get,
  ledgerEntriesFor,
  post,
  startApp,
  submit,
  testEnv,
  wagerBody,
  waitFor,
} from '../support/harness';

let t: TestApp;
beforeAll(async () => {
  t = await startApp(testEnv({ REFERENCE_BASE_DELAY_MS: '100', REFERENCE_MAX_DELAY_MS: '200', REFERENCE_MAX_ATTEMPTS: '4' }));
});
afterAll(() => t.close());

describe('wallets', () => {
  test('criação com saldo positivo grava OPENING + CREDIT de forma atômica', async () => {
    const wallet = await createWallet(t.url, '1000.00');
    expect((await get(t.url, `/wallets/${wallet.id}`)).body).toMatchObject({
      balance: { amount: '1000.00', currency: 'BRL' },
      version: 1,
    });
    const [opening] = await db`SELECT kind, status FROM wager_transactions WHERE wallet_id = ${wallet.id}`;
    expect(opening).toMatchObject({ kind: 'OPENING', status: 'PROCESSED' });
    expect((await expectWalletConsistent(wallet.id)).entries).toBe(1);
  });

  test('player + moeda duplicados geram 409; outra moeda é permitida', async () => {
    const wallet = await createWallet(t.url, '1.00');
    const dup = await post(t.url, '/wallets', { playerId: wallet.playerId, initialBalance: { amount: '5.00', currency: 'BRL' } });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe('WALLET_ALREADY_EXISTS');
    const usd = await post(t.url, '/wallets', { playerId: wallet.playerId, initialBalance: { amount: '5.00', currency: 'USD' } });
    expect(usd.status).toBe(201);
  });

  test('payloads inválidos geram 400', async () => {
    for (const amount of ['1e3', '-1.00', '1.001', '', 'NaN']) {
      const res = await post(t.url, '/wallets', { playerId: crypto.randomUUID(), initialBalance: { amount, currency: 'BRL' } });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('INVALID_PAYLOAD');
    }
    expect((await get(t.url, `/wallets/${crypto.randomUUID()}`)).status).toBe(404);
  });
});

describe('envio de transações', () => {
  test('BET seguida de replay idempotente devolve o resultado original (inclusive o saldo da época)', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const bet = wagerBody(wallet, { money: { amount: '25.00', currency: 'BRL' } });
    const first = await submit(t.url, bet);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '75.00' }, idempotentReplay: false });

    await submit(t.url, wagerBody(wallet, { kind: 'WIN', money: { amount: '50.00', currency: 'BRL' } }));

    const replay = await submit(t.url, bet);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ ...first.body, idempotentReplay: true });
    expect(await ledgerEntriesFor(first.body.transactionId)).toBe(1);
    await expectWalletConsistent(wallet.id);
  });

  test('mesma idempotency key com outro payload gera 409, nunca replay', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const bet = wagerBody(wallet);
    await submit(t.url, bet);
    const res = await submit(t.url, { ...bet, money: { amount: '10.01', currency: 'BRL' } });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('IDEMPOTENCY_CONFLICT');
    // o id de transação do provedor também é protegido sob outra key
    const other = await submit(t.url, bet, 'some-other-key');
    expect(other.status).toBe(409);
  });

  test('o hash ignora formatação: "10.5" e "10.50" são o mesmo payload', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const bet = wagerBody(wallet, { money: { amount: '10.5', currency: 'BRL' } });
    await submit(t.url, bet);
    const res = await submit(t.url, { ...bet, money: { amount: '10.50', currency: 'BRL' } });
    expect(res.body.idempotentReplay).toBe(true);
  });

  test('os status HTTP distinguem cada situação', async () => {
    const wallet = await createWallet(t.url, '10.00');
    const noKey = await post(t.url, '/wagering/transactions', wagerBody(wallet));
    expect(noKey.status).toBe(400);
    expect((await submit(t.url, wagerBody(wallet, { kind: 'OPENING' }))).status).toBe(400);
    expect((await submit(t.url, wagerBody(wallet, { kind: 'REFUND' }))).status).toBe(400);
    expect((await submit(t.url, wagerBody(wallet, { money: { amount: '1e2', currency: 'BRL' } }))).status).toBe(400);
    expect((await submit(t.url, wagerBody({ ...wallet, id: crypto.randomUUID() }))).status).toBe(404);

    const rejected = await submit(t.url, wagerBody(wallet, { money: { amount: '10.01', currency: 'BRL' } }));
    expect(rejected.status).toBe(422);
    expect(rejected.body).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' });

    const pending = await submit(t.url, wagerBody(wallet, { kind: 'ROLLBACK', referenceExternalTransactionId: 'nope' }));
    expect(pending.status).toBe(202);
    expect(pending.body.status).toBe('PENDING_REFERENCE');
  });

  test('conflitos de moeda e titularidade são rejeições de negócio persistidas', async () => {
    const wallet = await createWallet(t.url, '10.00');
    const usd = await submit(t.url, wagerBody(wallet, { money: { amount: '1.00', currency: 'USD' } }));
    expect(usd.body).toMatchObject({ status: 'REJECTED', failureCode: 'CURRENCY_MISMATCH' });
    const stranger = await submit(t.url, wagerBody(wallet, { playerId: crypto.randomUUID() }));
    expect(stranger.body).toMatchObject({ status: 'REJECTED', failureCode: 'WALLET_PLAYER_MISMATCH' });
    await expectWalletConsistent(wallet.id);
  });

  test('LOSS é registrada sem mover o saldo', async () => {
    const wallet = await createWallet(t.url, '10.00');
    const loss = await submit(t.url, wagerBody(wallet, { kind: 'LOSS', money: { amount: '0.00', currency: 'BRL' } }));
    expect(loss.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '10.00' } });
    expect(await ledgerEntriesFor(loss.body.transactionId)).toBe(0);
    expect((await get(t.url, `/wallets/${wallet.id}`)).body.version).toBe(1);
  });

  test('REFUND e ROLLBACK revertem exatamente uma vez', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const bet = wagerBody(wallet, { money: { amount: '30.00', currency: 'BRL' } });
    await submit(t.url, bet);
    const refund = wagerBody(wallet, { kind: 'REFUND', money: bet.money, referenceExternalTransactionId: bet.externalTransactionId });
    expect((await submit(t.url, refund)).body).toMatchObject({ status: 'PROCESSED', balance: { amount: '100.00' } });

    const again = wagerBody(wallet, { kind: 'ROLLBACK', money: bet.money, referenceExternalTransactionId: bet.externalTransactionId });
    expect((await submit(t.url, again)).body.failureCode).toBe('REFERENCE_ALREADY_REVERSED');

    const undoRefund = wagerBody(wallet, { kind: 'ROLLBACK', money: bet.money, referenceExternalTransactionId: refund.externalTransactionId });
    expect((await submit(t.url, undoRefund)).body).toMatchObject({ status: 'PROCESSED', balance: { amount: '70.00' } });
    await expectWalletConsistent(wallet.id);
  });

  test('ROLLBACK de WIN que deixaria o saldo negativo tem código de falha próprio', async () => {
    const wallet = await createWallet(t.url, '0.00');
    const win = wagerBody(wallet, { kind: 'WIN', money: { amount: '50.00', currency: 'BRL' } });
    await submit(t.url, win);
    await submit(t.url, wagerBody(wallet, { money: { amount: '45.00', currency: 'BRL' } }));
    const rollback = await submit(t.url, wagerBody(wallet, { kind: 'ROLLBACK', money: win.money, referenceExternalTransactionId: win.externalTransactionId }));
    expect(rollback.body).toMatchObject({ status: 'REJECTED', failureCode: 'REVERSAL_INSUFFICIENT_FUNDS' });
    await expectWalletConsistent(wallet.id);
  });
});

describe('referências fora de ordem', () => {
  test('REFUND antes da BET aguarda e é aplicado pelo worker quando a BET chega', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const bet = wagerBody(wallet, { money: { amount: '20.00', currency: 'BRL' } });
    const refund = wagerBody(wallet, { kind: 'REFUND', money: bet.money, referenceExternalTransactionId: bet.externalTransactionId });

    const early = await submit(t.url, refund);
    expect(early.status).toBe(202);
    expect((await submit(t.url, bet)).body.balance.amount).toBe('80.00');

    const done = await waitFor(
      () => get(t.url, `/wagering/transactions/${early.body.transactionId}`),
      (r) => r.body.status === 'PROCESSED',
    );
    expect(done.body.balance.amount).toBe('100.00');
    expect((await get(t.url, `/wallets/${wallet.id}`)).body.balance.amount).toBe('100.00');

    // um replay agora devolve o estado final
    expect((await submit(t.url, refund)).body).toMatchObject({ status: 'PROCESSED', idempotentReplay: true });
    await expectWalletConsistent(wallet.id);
  });

  test('referência que nunca chega termina REJECTED com REFERENCE_NOT_FOUND e evento', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const pending = await submit(t.url, wagerBody(wallet, { kind: 'ROLLBACK', referenceExternalTransactionId: 'ghost' }));
    const final = await waitFor(
      () => get(t.url, `/wagering/transactions/${pending.body.transactionId}`),
      (r) => r.body.status === 'REJECTED',
    );
    expect(final.body.failureCode).toBe('REFERENCE_NOT_FOUND');
    const events = await db`SELECT event_type FROM outbox_messages WHERE aggregate_id = ${pending.body.transactionId} ORDER BY occurred_at`;
    expect(events.map((e: { event_type: string }) => e.event_type)).toEqual([
      'WagerTransactionPendingReference',
      'WagerTransactionRejected',
    ]);
  });
});

describe('consultas, ledger e reconciliação', () => {
  test('consulta por id interno e por id do provedor', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const bet = wagerBody(wallet);
    const { body } = await submit(t.url, bet);
    const byId = await get(t.url, `/wagering/transactions/${body.transactionId}`);
    const byExternal = await get(t.url, `/providers/provider-a/wagering/transactions/${bet.externalTransactionId}`);
    expect(byId.body).toEqual(byExternal.body);
    expect(byId.body).toMatchObject({ kind: 'BET', status: 'PROCESSED', money: { amount: '10.00', currency: 'BRL' } });
  });

  test('a paginação do ledger usa cursor opaco e estável', async () => {
    const wallet = await createWallet(t.url, '100.00');
    for (let i = 0; i < 5; i++) await submit(t.url, wagerBody(wallet, { money: { amount: '1.00', currency: 'BRL' } }));
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `?limit=2&cursor=${cursor}` : '?limit=2';
      const page = await get(t.url, `/wallets/${wallet.id}/ledger${query}`);
      seen.push(...page.body.items.map((e: { walletVersion: number }) => e.walletVersion));
      cursor = page.body.nextCursor;
    } while (cursor);
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
    expect((await get(t.url, `/wallets/${wallet.id}/ledger?cursor=garbage`)).status).toBe(400);
  });

  test('a reconciliação informa a divergência sem corrigi-la', async () => {
    const wallet = await createWallet(t.url, '100.00');
    await submit(t.url, wagerBody(wallet));
    const ok = await post(t.url, `/wallets/${wallet.id}/reconciliation`, {});
    expect(ok.body).toMatchObject({ consistent: true, checkedEntries: 2, difference: { amount: '0.00' } });

    // Simula uma intervenção manual direto no banco.
    await db`UPDATE wallets SET balance = balance + 5 WHERE id = ${wallet.id}`;
    const bad = await post(t.url, `/wallets/${wallet.id}/reconciliation`, {});
    expect(bad.body).toMatchObject({
      consistent: false,
      storedBalance: { amount: '95.00' },
      calculatedBalance: { amount: '90.00' },
      difference: { amount: '5.00' },
    });
    expect((await get(t.url, `/wallets/${wallet.id}`)).body.balance.amount).toBe('95.00'); // não é corrigido silenciosamente
    const metrics = await (await fetch(`${t.url}/metrics`)).text();
    expect(metrics).toMatch(/wagering_reconciliation_divergences_total [1-9]/);
  });
});

describe('atomicidade', () => {
  test('falha depois de gravar o ledger desfaz wallet, transação, ledger e outbox juntos', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const uow = t.app.get(UnitOfWork);
    const realRun = uow.run.bind(uow);
    const spy = spyOn(uow, 'run').mockImplementation(((work: (s: WageringStore) => Promise<unknown>, iso) =>
      realRun(async (store) => {
        store.enqueueEvents = async () => {
          throw new Error('falha simulada ao gravar o outbox');
        };
        return work(store);
      }, iso)) as typeof uow.run);
    const bet = wagerBody(wallet, { money: { amount: '60.00', currency: 'BRL' } });
    try {
      expect((await submit(t.url, bet)).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    const [{ n }] = await db`SELECT COUNT(*)::int AS n FROM wager_transactions WHERE external_transaction_id = ${bet.externalTransactionId}`;
    expect(n).toBe(0);
    expect((await get(t.url, `/wallets/${wallet.id}`)).body).toMatchObject({ balance: { amount: '100.00' }, version: 1 });
    expect((await expectWalletConsistent(wallet.id)).entries).toBe(1);
    // e a mesma requisição funciona depois
    expect((await submit(t.url, bet)).body).toMatchObject({ status: 'PROCESSED', idempotentReplay: false });
  });

  test('falhas transitórias de infraestrutura viram 503 com Retry-After', async () => {
    const wallet = await createWallet(t.url, '100.00');
    const { InfrastructureUnavailableError } = await import('../../src/application/errors');
    const svc = t.app.get(WageringService);
    const spy = spyOn(svc, 'submit').mockRejectedValueOnce(new InfrastructureUnavailableError('banco de dados indisponível'));
    const res = await fetch(`${t.url}/wagering/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': 'k-503' },
      body: JSON.stringify(wagerBody(wallet)),
    });
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('1');
  });
});

describe('health', () => {
  test('liveness e readiness são abertos e checam PostgreSQL e SQS', async () => {
    expect((await get(t.url, '/health/live')).body).toEqual({ status: 'ok' });
    expect((await get(t.url, '/health/ready')).body).toEqual({ status: 'ok', checks: { postgres: 'up', sqs: 'up' } });
  });
});
