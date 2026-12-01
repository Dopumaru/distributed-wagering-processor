import { describe, expect, spyOn, test } from 'bun:test';
import { OutboxPublisher } from '../../src/infrastructure/workers/outbox.publisher';
import { SqsGateway } from '../../src/infrastructure/sqs/sqs.gateway';
import {
  createWallet,
  db,
  drainQueue,
  startApp,
  submit,
  testEnv,
  wagerBody,
  waitFor,
} from '../support/harness';

async function pendingFor(walletId: string): Promise<number> {
  const [{ n }] = await db`
    SELECT COUNT(*)::int AS n FROM outbox_messages
     WHERE published_at IS NULL AND (aggregate_id = ${walletId} OR payload->'data'->>'walletId' = ${walletId})`;
  return n;
}

describe('outbox transacional', () => {
  test('eventos são gravados junto com a mudança e publicados depois, com envelope estável', async () => {
    const t = await startApp();
    try {
      const wallet = await createWallet(t.url, '100.00');
      await submit(t.url, wagerBody(wallet, { money: { amount: '10.00', currency: 'BRL' } }));
      await submit(t.url, wagerBody(wallet, { kind: 'LOSS', money: { amount: '0.00', currency: 'BRL' } }));
      await waitFor(() => pendingFor(wallet.id), (n) => n === 0);

      const events = (await drainQueue(t.sqs, 'events'))
        .map((m) => m.body)
        .filter((e) => e.aggregateId === wallet.id || e.data?.walletId === wallet.id);
      const types = events.map((e) => e.eventType).sort();
      expect(types).toEqual([
        'WagerTransactionProcessed', // abertura
        'WagerTransactionProcessed', // aposta
        'WagerTransactionProcessed', // LOSS
        'WalletBalanceChanged', // abertura
        'WalletBalanceChanged', // aposta (LOSS não muda nada)
      ]);
      const change = events.find((e) => e.eventType === 'WalletBalanceChanged' && e.data.walletVersion === 2);
      expect(change).toMatchObject({
        version: 1,
        aggregateId: wallet.id,
        data: {
          direction: 'DEBIT',
          money: { amount: '10.00', currency: 'BRL' },
          balanceBefore: { amount: '100.00', currency: 'BRL' },
          balanceAfter: { amount: '90.00', currency: 'BRL' },
        },
      });
      expect(typeof change.eventId).toBe('string');
      expect(typeof change.correlationId).toBe('string');
      expect(Number.isNaN(Date.parse(change.occurredAt))).toBe(false);
    } finally {
      await t.close();
    }
  });

  test('commit e o processo morre antes de publicar: outra instância publica', async () => {
    const env = testEnv();
    // Instância "morta": confirma as mudanças de negócio, mas nunca roda o publisher.
    const dead = await startApp({ ...env, OUTBOX_PUBLISHER_ENABLED: 'false' });
    const wallet = await createWallet(dead.url, '100.00');
    await submit(dead.url, wagerBody(wallet));
    await dead.close();
    expect(await pendingFor(wallet.id)).toBe(4);

    const survivor = await startApp(env);
    try {
      await waitFor(() => pendingFor(wallet.id), (n) => n === 0);
      const events = await drainQueue(survivor.sqs, 'events');
      const mine = events.filter((e) => e.body.aggregateId === wallet.id || e.body.data?.walletId === wallet.id);
      expect(mine).toHaveLength(4);
    } finally {
      await survivor.close();
    }
  });

  test('dois publishers concorrentes no mesmo outbox nunca enviam a mesma linha duas vezes', async () => {
    const env = testEnv({ OUTBOX_PUBLISHER_ENABLED: 'false', OUTBOX_BATCH_SIZE: '5' });
    const a = await startApp(env);
    const b = await startApp(env);
    try {
      const wallet = await createWallet(a.url, '1000.00');
      await Promise.all(Array.from({ length: 20 }, () => submit(a.url, wagerBody(wallet, { money: { amount: '1.00', currency: 'BRL' } }))));
      const total = await pendingFor(wallet.id);
      expect(total).toBe(42); // abertura (2) + 20 apostas x 2

      const sentIds: string[] = [];
      for (const app of [a, b]) {
        const sqs = app.app.get(SqsGateway);
        const real = sqs.publishEvents.bind(sqs);
        spyOn(sqs, 'publishEvents').mockImplementation(async (messages) => {
          sentIds.push(...messages.map((m) => m.id));
          await Bun.sleep(5); // aumenta a janela da corrida
          return real(messages);
        });
      }
      const pa = a.app.get(OutboxPublisher);
      const pb = b.app.get(OutboxPublisher);
      const drain = async (p: OutboxPublisher) => {
        while ((await p.publishBatch()) > 0) {
          // continua até não sobrar nada para este publisher
        }
      };
      await Promise.all([drain(pa), drain(pb), drain(pa), drain(pb)]);

      expect(await pendingFor(wallet.id)).toBe(0);
      expect(sentIds).toHaveLength(total);
      expect(new Set(sentIds).size).toBe(total);
    } finally {
      await a.close();
      await b.close();
    }
  });

  test('publicação com falha é reagendada com backoff e publicada depois', async () => {
    const t = await startApp(testEnv({ OUTBOX_PUBLISHER_ENABLED: 'false' }));
    try {
      const wallet = await createWallet(t.url, '100.00');
      const sqs = t.app.get(SqsGateway);
      const spy = spyOn(sqs, 'publishEvents').mockRejectedValueOnce(new Error('broker fora do ar'));
      const publisher = t.app.get(OutboxPublisher);

      expect(await publisher.publishBatch()).toBe(0);
      const [failed] = await db`
        SELECT attempts, next_attempt_at > now() AS deferred FROM outbox_messages
         WHERE published_at IS NULL AND aggregate_id <> ${wallet.id} AND payload->'data'->>'walletId' = ${wallet.id}`;
      expect(failed).toMatchObject({ attempts: 1, deferred: true });

      spy.mockRestore();
      await Bun.sleep(1_100); // o primeiro passo do backoff é 1s
      await waitFor(async () => (await publisher.publishBatch(), pendingFor(wallet.id)), (n) => n === 0);
    } finally {
      await t.close();
    }
  });
});
