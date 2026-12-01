import {
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SQSClient,
  SendMessageBatchCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { AppConfig } from '../../config';
import type { OutboxMessage } from '../../domain/outbox-message';
import { errorFields, logger } from '../../observability/logger';

/**
 * Camada fina sobre o cliente SQS: criação das filas + as poucas chamadas que a aplicação faz.
 * As filas são criadas de forma idempotente na inicialização (em produção isso fica com a IaC).
 */
@Injectable()
export class SqsGateway implements OnModuleInit {
  readonly client: SQSClient;
  private urls: { wager: string; dlq: string; events: string } | undefined;

  constructor(private readonly config: AppConfig) {
    this.client = new SQSClient({
      endpoint: config.sqs.endpoint,
      region: config.sqs.region,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
      maxAttempts: 2,
      requestHandler: { connectionTimeout: 2_000, requestTimeout: (config.sqs.waitTimeSeconds + 10) * 1_000 },
    });
  }

  async onModuleInit(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        this.urls = await this.ensureQueues();
        return;
      } catch (error) {
        if (attempt >= 15) throw error;
        logger.warn({ attempt, ...errorFields(error) }, 'SQS ainda inacessível, tentando criar as filas de novo');
        await Bun.sleep(2_000);
      }
    }
  }

  get queueUrls(): { wager: string; dlq: string; events: string } {
    if (!this.urls) throw new Error('as filas SQS não foram inicializadas');
    return this.urls;
  }

  receive(signal: AbortSignal): Promise<Message[]> {
    return this.client
      .send(
        new ReceiveMessageCommand({
          QueueUrl: this.queueUrls.wager,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: this.config.sqs.waitTimeSeconds,
          AttributeNames: ['All'],
          MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
        }),
        { abortSignal: signal },
      )
      .then((r) => r.Messages ?? []);
  }

  async ack(message: Message): Promise<void> {
    await this.client.send(new DeleteMessageCommand({ QueueUrl: this.queueUrls.wager, ReceiptHandle: message.ReceiptHandle }));
  }

  async delay(message: Message, seconds: number): Promise<void> {
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.queueUrls.wager,
        ReceiptHandle: message.ReceiptHandle,
        VisibilityTimeout: seconds,
      }),
    );
  }

  async deadLetter(message: Message, reason: string, detail: string): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrls.dlq,
        MessageBody: message.Body ?? '',
        MessageGroupId: message.Attributes?.MessageGroupId ?? 'dead-letter',
        MessageDeduplicationId: message.MessageId,
        MessageAttributes: {
          reason: { DataType: 'String', StringValue: reason },
          detail: { DataType: 'String', StringValue: detail.slice(0, 1_000) || '-' },
        },
      }),
    );
    await this.ack(message);
  }

  /**
   * Publica até 10 eventos numa chamada e devolve os ids que o SQS recusou.
   * Grupo = agregado (ordem por agregado); dedup id = id do evento (a deduplicação do broker é só otimização).
   */
  async publishEvents(messages: OutboxMessage[]): Promise<Set<string>> {
    const result = await this.client.send(
      new SendMessageBatchCommand({
        QueueUrl: this.queueUrls.events,
        Entries: messages.map((message, index) => ({
          Id: String(index),
          MessageBody: JSON.stringify(message.payload),
          MessageGroupId: message.aggregateId,
          MessageDeduplicationId: message.id,
          MessageAttributes: { eventType: { DataType: 'String', StringValue: message.eventType } },
        })),
      }),
    );
    return new Set((result.Failed ?? []).map((f) => messages[Number(f.Id)]!.id));
  }

  async ping(): Promise<void> {
    await this.client.send(
      new GetQueueAttributesCommand({ QueueUrl: this.queueUrls.wager, AttributeNames: ['QueueArn'] }),
    );
  }

  private async ensureQueues(): Promise<{ wager: string; dlq: string; events: string }> {
    const fifo = { FifoQueue: 'true', ContentBasedDeduplication: 'false' };
    const dlq = await this.createQueue(this.config.sqs.wagerDlq, { ...fifo, MessageRetentionPeriod: '1209600' });
    const attributes = await this.client.send(new GetQueueAttributesCommand({ QueueUrl: dlq, AttributeNames: ['QueueArn'] }));
    const wager = await this.createQueue(this.config.sqs.wagerQueue, {
      ...fifo,
      VisibilityTimeout: String(this.config.sqs.visibilityTimeoutSeconds),
      // Só rede de segurança (ex.: mensagem que derruba o processo): o consumidor manda para a DLQ explicitamente antes disso.
      RedrivePolicy: JSON.stringify({
        deadLetterTargetArn: attributes.Attributes?.QueueArn,
        maxReceiveCount: this.config.sqs.maxAttempts + 2,
      }),
    });
    const events = await this.createQueue(this.config.sqs.eventsQueue, fifo);
    return { wager, dlq, events };
  }

  private async createQueue(name: string, attributes: Record<string, string>): Promise<string> {
    const result = await this.client.send(new CreateQueueCommand({ QueueName: name, Attributes: attributes }));
    if (!result.QueueUrl) throw new Error(`não foi possível criar a fila ${name}`);
    return result.QueueUrl;
  }
}
