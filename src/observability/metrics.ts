import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

@Injectable()
export class Metrics {
  readonly registry = new Registry();

  readonly transactions = new Counter({
    name: 'wagering_transactions_total',
    help: 'Transações de aposta por status resultante',
    labelNames: ['kind', 'status', 'source'] as const,
    registers: [this.registry],
  });

  readonly duplicates = new Counter({
    name: 'wagering_duplicates_total',
    help: 'Duplicatas detectadas (replays idempotentes e mensagens já vistas no inbox)',
    labelNames: ['source'] as const,
    registers: [this.registry],
  });

  readonly idempotencyConflicts = new Counter({
    name: 'wagering_idempotency_conflicts_total',
    help: 'Mesma idempotency key recebida com payload diferente',
    registers: [this.registry],
  });

  readonly retries = new Counter({
    name: 'wagering_retries_total',
    help: 'Retentativas por motivo',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  readonly dlqMessages = new Counter({
    name: 'wagering_dlq_messages_total',
    help: 'Mensagens movidas para a DLQ',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  readonly lockConflicts = new Counter({
    name: 'wagering_lock_conflicts_total',
    help: 'Timeouts de lock, deadlocks, falhas de serialização e corridas de chave única',
    registers: [this.registry],
  });

  readonly outboxLag = new Gauge({
    name: 'wagering_outbox_lag_seconds',
    help: 'Idade da mensagem de outbox mais antiga ainda não publicada',
    registers: [this.registry],
  });

  readonly outboxPending = new Gauge({
    name: 'wagering_outbox_pending',
    help: 'Mensagens de outbox não publicadas',
    registers: [this.registry],
  });

  readonly outboxPublished = new Counter({
    name: 'wagering_outbox_published_total',
    help: 'Mensagens de outbox publicadas',
    registers: [this.registry],
  });

  readonly processingDuration = new Histogram({
    name: 'wagering_processing_duration_seconds',
    help: 'Latência de processamento das transações de aposta',
    labelNames: ['source'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  readonly reconciliationDivergences = new Counter({
    name: 'wagering_reconciliation_divergences_total',
    help: 'Wallets cujo saldo armazenado difere do ledger',
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry });
  }
}
