import { z } from 'zod';
import type { ReferenceRetryPolicy } from './domain/wager-transaction';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const envSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(3000),
  DATABASE_URL: z.string().default('postgres://wallet:wallet@localhost:5432/wallet'),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  DB_LOCK_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),

  SQS_ENDPOINT: z.string().default('http://localhost:4566'),
  AWS_REGION: z.string().default('us-east-1'),
  QUEUE_PREFIX: z.string().default(''),
  SQS_WAIT_TIME_SECONDS: z.coerce.number().int().min(0).max(20).default(5),
  SQS_VISIBILITY_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  SQS_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  SQS_RETRY_BASE_DELAY_SECONDS: z.coerce.number().int().positive().default(2),

  CONSUMER_ENABLED: bool.default('true'),
  OUTBOX_PUBLISHER_ENABLED: bool.default('true'),
  PENDING_REFERENCE_WORKER_ENABLED: bool.default('true'),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(500),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().positive().default(100),
  PENDING_REFERENCE_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1_000),

  REFERENCE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  REFERENCE_BASE_DELAY_MS: z.coerce.number().int().positive().default(2_000),
  REFERENCE_MAX_DELAY_MS: z.coerce.number().int().positive().default(60_000),

  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Injeção de falha só para testes: "crash-before-ack" encerra o processo logo após o commit de uma mensagem SQS. */
  FAULT_INJECTION: z.enum(['none', 'crash-before-ack']).default('none'),
});

export class AppConfig {
  readonly port: number;
  readonly databaseUrl: string;
  readonly dbPoolMax: number;
  readonly dbLockTimeoutMs: number;
  readonly sqs: {
    endpoint: string;
    region: string;
    wagerQueue: string;
    wagerDlq: string;
    eventsQueue: string;
    waitTimeSeconds: number;
    visibilityTimeoutSeconds: number;
    maxAttempts: number;
    retryBaseDelaySeconds: number;
  };
  readonly workers: {
    consumerEnabled: boolean;
    outboxEnabled: boolean;
    pendingReferenceEnabled: boolean;
    outboxIntervalMs: number;
    outboxBatchSize: number;
    pendingReferenceIntervalMs: number;
  };
  readonly referenceRetry: ReferenceRetryPolicy;
  readonly shutdownTimeoutMs: number;
  readonly logLevel: string;
  readonly faultInjection: 'none' | 'crash-before-ack';

  private constructor(env: z.infer<typeof envSchema>) {
    this.port = env.PORT;
    this.databaseUrl = env.DATABASE_URL;
    this.dbPoolMax = env.DB_POOL_MAX;
    this.dbLockTimeoutMs = env.DB_LOCK_TIMEOUT_MS;
    this.sqs = {
      endpoint: env.SQS_ENDPOINT,
      region: env.AWS_REGION,
      wagerQueue: `${env.QUEUE_PREFIX}wager-transactions.fifo`,
      wagerDlq: `${env.QUEUE_PREFIX}wager-transactions-dlq.fifo`,
      eventsQueue: `${env.QUEUE_PREFIX}wallet-events.fifo`,
      waitTimeSeconds: env.SQS_WAIT_TIME_SECONDS,
      visibilityTimeoutSeconds: env.SQS_VISIBILITY_TIMEOUT_SECONDS,
      maxAttempts: env.SQS_MAX_ATTEMPTS,
      retryBaseDelaySeconds: env.SQS_RETRY_BASE_DELAY_SECONDS,
    };
    this.workers = {
      consumerEnabled: env.CONSUMER_ENABLED,
      outboxEnabled: env.OUTBOX_PUBLISHER_ENABLED,
      pendingReferenceEnabled: env.PENDING_REFERENCE_WORKER_ENABLED,
      outboxIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
      outboxBatchSize: env.OUTBOX_BATCH_SIZE,
      pendingReferenceIntervalMs: env.PENDING_REFERENCE_POLL_INTERVAL_MS,
    };
    this.referenceRetry = {
      maxAttempts: env.REFERENCE_MAX_ATTEMPTS,
      baseDelayMs: env.REFERENCE_BASE_DELAY_MS,
      maxDelayMs: env.REFERENCE_MAX_DELAY_MS,
    };
    this.shutdownTimeoutMs = env.SHUTDOWN_TIMEOUT_MS;
    this.logLevel = env.LOG_LEVEL;
    this.faultInjection = env.FAULT_INJECTION;
  }

  static fromEnv(env: Record<string, string | undefined> = process.env): AppConfig {
    return new AppConfig(envSchema.parse(env));
  }
}
