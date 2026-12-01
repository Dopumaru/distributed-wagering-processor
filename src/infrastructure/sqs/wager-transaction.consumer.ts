import type { Message } from '@aws-sdk/client-sqs';
import { type BeforeApplicationShutdown, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { z } from 'zod';
import { idempotencyKeySchema, parse, wagerPayloadSchema } from '../../application/commands';
import { ApplicationError, IdempotencyConflictError, NotFoundError, ValidationError } from '../../application/errors';
import { WageringService } from '../../application/wagering.service';
import { AppConfig } from '../../config';
import { DomainError } from '../../domain/errors';
import { errorFields, logger, withLogContext } from '../../observability/logger';
import { Metrics } from '../../observability/metrics';
import { sleep } from '../workers/background-loop';
import { SqsGateway } from './sqs.gateway';

export const CONSUMER_NAME = 'wager-transactions-consumer';

const messageSchema = z.object({
  messageId: z.string().trim().min(1).max(200),
  type: z.literal('WagerTransactionRequested'),
  occurredAt: z.string().datetime(),
  correlationId: z.string().max(200).optional(),
  data: wagerPayloadSchema.extend({ idempotencyKey: idempotencyKeySchema }),
});

type WagerMessage = z.infer<typeof messageSchema>;

/**
 * Consome wager-transactions.fifo usando o mesmo caso de uso do HTTP.
 *  - resultado de negócio (processada ou rejeitada) -> ack após o commit
 *  - conflito de negócio (conflito de idempotência, wallet inexistente) -> ack, com log
 *  - mensagem inválida -> DLQ imediata (tentar de novo não resolve)
 *  - qualquer outro erro -> transitório: retry com backoff via visibility timeout; após maxAttempts -> FAILED + DLQ
 */
@Injectable()
export class WagerTransactionConsumer implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private running = false;
  private loop: Promise<void> | undefined;
  private abort = new AbortController();
  private readonly inFlight = new Map<string, Message>();

  constructor(
    private readonly sqs: SqsGateway,
    private readonly wagering: WageringService,
    private readonly config: AppConfig,
    private readonly metrics: Metrics,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.workers.consumerEnabled) this.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    this.loop = this.poll();
  }

  /** SIGTERM: para de receber e deixa as mensagens em andamento terminarem; o que ainda rodar após o timeout é devolvido à fila. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abort.abort();
    const finished = await Promise.race([
      this.loop?.then(() => true),
      sleep(this.config.shutdownTimeoutMs).then(() => false),
    ]);
    if (!finished) {
      await Promise.allSettled([...this.inFlight.values()].map((m) => this.sqs.delay(m, 0)));
      logger.warn({ released: this.inFlight.size }, 'timeout no desligamento: mensagens em andamento voltaram a ficar visíveis');
    }
  }

  private async poll(): Promise<void> {
    while (this.running) {
      try {
        const messages = await this.sqs.receive(this.abort.signal);
        await this.processBatch(messages);
      } catch (error) {
        if (!this.running) break;
        logger.error(errorFields(error), 'falha ao receber do SQS');
        await sleep(1_000, this.abort.signal);
      }
    }
  }

  /** Mesmo grupo (wallet) em sequência para manter a ordem FIFO; grupos diferentes em paralelo. */
  private async processBatch(messages: Message[]): Promise<void> {
    const groups = new Map<string, Message[]>();
    for (const message of messages) {
      const group = message.Attributes?.MessageGroupId ?? message.MessageId ?? '';
      groups.set(group, [...(groups.get(group) ?? []), message]);
    }
    await Promise.all(
      [...groups.values()].map(async (group) => {
        for (const message of group) await this.handle(message);
      }),
    );
  }

  async handle(message: Message): Promise<void> {
    const handle = message.ReceiptHandle ?? '';
    this.inFlight.set(handle, message);
    try {
      await this.process(message);
    } catch (error) {
      // ack/visibilidade falhou: a mensagem só volta a ficar visível e o inbox absorve a reentrega.
      logger.error({ sqsMessageId: message.MessageId, ...errorFields(error) }, 'falha ao finalizar a mensagem SQS');
    } finally {
      this.inFlight.delete(handle);
    }
  }

  private async process(message: Message): Promise<void> {
    let envelope: WagerMessage;
    try {
      envelope = parse(messageSchema, JSON.parse(message.Body ?? ''));
    } catch (error) {
      await this.deadLetter(message, 'invalid_message', error);
      return;
    }

    const { data } = envelope;
    const ctx = {
      correlationId: envelope.correlationId ?? envelope.messageId,
      causationId: envelope.messageId,
      inbox: { consumerName: CONSUMER_NAME, messageId: envelope.messageId },
    };

    await withLogContext(
      { correlationId: ctx.correlationId, messageId: envelope.messageId, walletId: data.walletId, providerId: data.providerId },
      async () => {
        const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
        try {
          const result = await this.wagering.submit(data, ctx);
          if (this.config.faultInjection === 'crash-before-ack') {
            logger.warn('injeção de falha: processo encerrando depois do commit e antes do ack');
            process.exit(137);
          }
          await this.sqs.ack(message);
          logger.info(
            { transactionId: result?.transaction.id, status: result?.transaction.status, duplicate: result === null },
            'mensagem SQS processada',
          );
        } catch (error) {
          if (error instanceof IdempotencyConflictError || error instanceof NotFoundError) {
            logger.warn(errorFields(error), 'mensagem SQS recusada por regra de negócio; ack enviado');
            await this.sqs.ack(message);
          } else if (error instanceof ValidationError || error instanceof DomainError) {
            await this.deadLetter(message, 'invalid_payload', error);
          } else if (receiveCount >= this.config.sqs.maxAttempts) {
            await this.wagering
              .recordFailure(data, ctx)
              .catch((e) => logger.error(errorFields(e), 'não foi possível registrar a transação FAILED'));
            await this.deadLetter(message, 'max_attempts_exceeded', error);
          } else {
            const delay = Math.min(this.config.sqs.retryBaseDelaySeconds * 2 ** (receiveCount - 1), 300);
            this.metrics.retries.inc({ reason: 'sqs_transient' });
            logger.warn({ receiveCount, retryInSeconds: delay, ...errorFields(error) }, 'falha transitória, nova tentativa agendada');
            await this.sqs.delay(message, delay);
          }
        }
      },
    );
  }

  private async deadLetter(message: Message, reason: string, error: unknown): Promise<void> {
    const detail = error instanceof ApplicationError || error instanceof Error ? error.message : String(error);
    logger.error({ sqsMessageId: message.MessageId, reason, ...errorFields(error) }, 'movendo mensagem para a DLQ');
    await this.sqs.deadLetter(message, reason, detail);
    this.metrics.dlqMessages.inc({ reason });
  }
}
