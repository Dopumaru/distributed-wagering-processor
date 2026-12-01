import { LockMode } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { type BeforeApplicationShutdown, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { AppConfig } from '../../config';
import { errorFields, logger } from '../../observability/logger';
import { Metrics } from '../../observability/metrics';
import { outboxRecord, toOutboxMessage } from '../persistence/mappers';
import { OutboxSchema } from '../persistence/records';
import { SqsGateway } from '../sqs/sqs.gateway';
import { BackgroundLoop } from './background-loop';

const SQS_BATCH_LIMIT = 10;

/**
 * Repassa ao SQS as linhas de outbox já confirmadas. Seguro com qualquer número de publishers concorrentes:
 * as linhas são reservadas com FOR UPDATE SKIP LOCKED, então dois publishers nunca pegam a mesma linha ao mesmo tempo.
 * Se o processo morrer depois de enviar e antes de gravar published_at, outra instância reenvia:
 * a entrega é at-least-once e os consumidores deduplicam pelo eventId.
 */
@Injectable()
export class OutboxPublisher extends BackgroundLoop implements OnApplicationBootstrap, BeforeApplicationShutdown {
  protected readonly loopName = 'outbox-publisher';
  protected readonly idleDelayMs: number;

  constructor(
    private readonly orm: MikroORM,
    private readonly sqs: SqsGateway,
    private readonly config: AppConfig,
    private readonly metrics: Metrics,
  ) {
    super();
    this.idleDelayMs = config.workers.outboxIntervalMs;
  }

  onApplicationBootstrap(): void {
    if (this.config.workers.outboxEnabled) this.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  protected async tick(): Promise<boolean> {
    const published = await this.publishBatch();
    await this.refreshLag();
    return published > 0;
  }

  async publishBatch(): Promise<number> {
    return this.orm.em.fork().transactional(async (em) => {
      const now = new Date();
      const records = await em.find(
        OutboxSchema,
        { publishedAt: null, nextAttemptAt: { $lte: now } },
        {
          orderBy: { occurredAt: 'asc', id: 'asc' },
          limit: this.config.workers.outboxBatchSize,
          lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE, // FOR UPDATE SKIP LOCKED
        },
      );

      let published = 0;
      for (let i = 0; i < records.length; i += SQS_BATCH_LIMIT) {
        const chunk = records.slice(i, i + SQS_BATCH_LIMIT);
        const messages = chunk.map(toOutboxMessage);
        let failed: Set<string>;
        try {
          failed = await this.sqs.publishEvents(messages);
        } catch (error) {
          logger.warn({ ...errorFields(error) }, 'falha ao publicar o outbox');
          failed = new Set(messages.map((m) => m.id));
        }
        messages.forEach((message, index) => {
          if (failed.has(message.id)) {
            message.scheduleRetry(now);
            this.metrics.retries.inc({ reason: 'outbox_publish' });
          } else {
            message.markPublished(new Date());
            published++;
          }
          em.assign(chunk[index]!, outboxRecord(message));
        });
        if (failed.size > 0) break; // provavelmente o broker está com problema: encerra o lote, o restante continua pendente
      }
      this.metrics.outboxPublished.inc(published);
      return published;
    });
  }

  async refreshLag(): Promise<void> {
    const [row] = await this.orm.em.fork().execute<Array<{ pending: number; lag: number }>>(
      `SELECT COUNT(*)::int AS pending,
              COALESCE(EXTRACT(EPOCH FROM now() - MIN(occurred_at)), 0)::float8 AS lag
         FROM outbox_messages WHERE published_at IS NULL`,
    );
    this.metrics.outboxPending.set(row?.pending ?? 0);
    this.metrics.outboxLag.set(row?.lag ?? 0);
  }
}
