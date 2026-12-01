import 'reflect-metadata';
import { GetQueueAttributesCommand, PurgeQueueCommand, ReceiveMessageCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { INestApplication } from '@nestjs/common';
import { SQL } from 'bun';
import { expect } from 'bun:test';
import { AppConfig } from '../../src/config';
import { newId } from '../../src/domain/ids';
import { SqsGateway } from '../../src/infrastructure/sqs/sqs.gateway';
import { migrate } from '../../src/infrastructure/persistence/migrate';
import { bootstrap } from '../../src/main';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://wallet:wallet@localhost:5432/wallet_test';
export const db = new SQL(TEST_DATABASE_URL);

let migrated: Promise<void> | undefined;
export function ensureMigrated(): Promise<void> {
  migrated ??= migrate(TEST_DATABASE_URL, 'up');
  return migrated;
}

/** Ambiente de uma instância de teste isolada: banco de teste + filas SQS próprias. */
export function testEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    DATABASE_URL: TEST_DATABASE_URL,
    QUEUE_PREFIX: `t-${newId().slice(-12)}-`,
    PORT: '0',
    LOG_LEVEL: 'error',
    SQS_WAIT_TIME_SECONDS: '1',
    OUTBOX_POLL_INTERVAL_MS: '100',
    PENDING_REFERENCE_POLL_INTERVAL_MS: '100',
    SHUTDOWN_TIMEOUT_MS: '5000',
    ...overrides,
  };
}

export interface TestApp {
  app: INestApplication;
  url: string;
  config: AppConfig;
  sqs: SqsGateway;
  close(): Promise<void>;
}

/** Sobe a aplicação real no mesmo processo (PostgreSQL e LocalStack reais). */
export async function startApp(env: Record<string, string> = testEnv()): Promise<TestApp> {
  await ensureMigrated();
  const config = AppConfig.fromEnv(env);
  const app = await bootstrap(config);
  const port = (app.getHttpServer().address() as { port: number }).port;
  return { app, url: `http://127.0.0.1:${port}`, config, sqs: app.get(SqsGateway), close: () => app.close() };
}

// ---- helpers HTTP

export interface WalletRef {
  id: string;
  playerId: string;
}

export async function createWallet(url: string, amount = '100.00', currency = 'BRL'): Promise<WalletRef> {
  const res = await post(url, '/wallets', { playerId: newId(), initialBalance: { amount, currency } });
  expect(res.status).toBe(201);
  return res.body as WalletRef;
}

export function wagerBody(wallet: WalletRef, overrides: Record<string, unknown> = {}) {
  return {
    providerId: 'provider-a',
    externalTransactionId: `tx-${newId()}`,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '10.00', currency: 'BRL' },
    ...overrides,
  };
}

type WagerLike = { providerId: string; externalTransactionId: string } & Record<string, unknown>;

export function submit(url: string, body: WagerLike, key?: string) {
  return post(url, '/wagering/transactions', body, {
    'Idempotency-Key': key ?? `${body.providerId}:${body.externalTransactionId}`,
  });
}

export async function post(url: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

export async function get(url: string, path: string) {
  const res = await fetch(url + path);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

// ---- helpers SQS

export function wagerMessage<T extends WagerLike>(data: T, messageId = newId()) {
  return {
    messageId,
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data: { idempotencyKey: `${data.providerId}:${data.externalTransactionId}`, ...data },
  };
}

/** Envia para a fila de apostas. Um dedup id novo por chamada simula o broker reentregando a mesma mensagem lógica. */
export async function sendMessage(sqs: SqsGateway, body: unknown, groupId: string): Promise<void> {
  await sqs.client.send(
    new SendMessageCommand({
      QueueUrl: sqs.queueUrls.wager,
      MessageBody: typeof body === 'string' ? body : JSON.stringify(body),
      MessageGroupId: groupId,
      MessageDeduplicationId: newId(),
    }),
  );
}

export async function queueDepth(sqs: SqsGateway, queue: 'wager' | 'dlq' | 'events'): Promise<number> {
  const { Attributes = {} } = await sqs.client.send(
    new GetQueueAttributesCommand({
      QueueUrl: sqs.queueUrls[queue],
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }),
  );
  return Number(Attributes.ApproximateNumberOfMessages ?? 0) + Number(Attributes.ApproximateNumberOfMessagesNotVisible ?? 0);
}

export async function drainQueue(sqs: SqsGateway, queue: 'dlq' | 'events'): Promise<Array<{ body: any; attributes: Record<string, string> }>> {
  const out: Array<{ body: any; attributes: Record<string, string> }> = [];
  for (let empty = 0; empty < 2; ) {
    const { Messages = [] } = await sqs.client.send(
      new ReceiveMessageCommand({
        QueueUrl: sqs.queueUrls[queue],
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        VisibilityTimeout: 60,
        MessageAttributeNames: ['All'],
      }),
    );
    if (Messages.length === 0) empty++;
    for (const m of Messages) {
      const attributes = Object.fromEntries(
        Object.entries(m.MessageAttributes ?? {}).map(([k, v]) => [k, v.StringValue ?? '']),
      );
      let body: unknown = m.Body;
      try {
        body = JSON.parse(m.Body ?? '');
      } catch {
        // mantém o corpo bruto
      }
      out.push({ body, attributes });
    }
  }
  return out;
}

export async function purge(sqs: SqsGateway, queue: 'wager' | 'dlq' | 'events'): Promise<void> {
  await sqs.client.send(new PurgeQueueCommand({ QueueUrl: sqs.queueUrls[queue] }));
}

// ---- verificações

export async function waitFor<T>(probe: () => Promise<T>, accept: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`condição não atendida em ${timeoutMs}ms; último valor: ${JSON.stringify(value)}`);
    await Bun.sleep(100);
  }
}

/** O invariante com que todo teste termina: wallet.balance == saldo reconstruído pelo ledger. */
export async function expectWalletConsistent(walletId: string): Promise<{ balance: string; entries: number }> {
  const [row] = await db`
    SELECT w.balance::text AS balance,
           COALESCE((SELECT SUM(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)
                       FROM wallet_ledger_entries WHERE wallet_id = w.id), 0)::numeric(20,2)::text AS ledger,
           (SELECT COUNT(*) FROM wallet_ledger_entries WHERE wallet_id = w.id)::int AS entries
      FROM wallets w WHERE w.id = ${walletId}`;
  expect(row).toBeDefined();
  expect(row.balance).toBe(row.ledger);
  return { balance: row.balance, entries: row.entries };
}

export async function ledgerEntriesFor(transactionId: string): Promise<number> {
  const [row] = await db`SELECT COUNT(*)::int AS n FROM wallet_ledger_entries WHERE transaction_id = ${transactionId}`;
  return row.n;
}

// ---- helpers multiprocesso

export interface Instance {
  url: string;
  proc: ReturnType<typeof Bun.spawn>;
  kill(): Promise<void>;
}

/** Inicia um processo real e separado do sistema operacional rodando o serviço. */
export async function spawnInstance(env: Record<string, string>): Promise<Instance> {
  const port = 3100 + Math.floor(Math.random() * 800);
  const proc = Bun.spawn([process.execPath, 'run', 'src/main.ts'], {
    env: { ...process.env, ...env, PORT: String(port) },
    stdout: 'ignore',
    stderr: 'inherit',
  });
  const url = `http://127.0.0.1:${port}`;
  await waitFor(
    () => fetch(`${url}/health/ready`).then((r) => r.status).catch(() => 0),
    (s) => s === 200 || proc.exitCode !== null,
    40_000,
  );
  if (proc.exitCode !== null) throw new Error(`a instância encerrou antes da hora com código ${proc.exitCode}`);
  return {
    url,
    proc,
    kill: async () => {
      proc.kill('SIGKILL');
      await proc.exited;
    },
  };
}
