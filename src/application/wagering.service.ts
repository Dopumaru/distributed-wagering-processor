import { Injectable } from '@nestjs/common';
import { AppConfig } from '../config';
import {
  type EventContext,
  type IntegrationEvent,
  WagerTransactionFailed,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../domain/events';
import { FailureCode } from '../domain/failure-code';
import { newId } from '../domain/ids';
import { InboxMessage } from '../domain/inbox-message';
import { Money } from '../domain/money';
import { processWager } from '../domain/wager-processor';
import type { Wallet } from '../domain/wallet';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from '../domain/wager-transaction';
import { addLogContext, logger } from '../observability/logger';
import { Metrics } from '../observability/metrics';
import { type SubmitWagerCommand, payloadHash } from './commands';
import { IdempotencyConflictError, NotFoundError } from './errors';
import { UnitOfWork, type WageringStore } from './ports';
import { retryOnConflict } from './retry';

export interface WagerResult {
  transaction: WagerTransaction;
  idempotentReplay: boolean;
}

export interface WagerContext {
  correlationId: string;
  causationId?: string;
  /** Presente quando o comando veio da fila: habilita a deduplicação pelo inbox na mesma transação. */
  inbox?: { consumerName: string; messageId: string };
}

type Source = 'http' | 'sqs';

/**
 * Ponto de entrada único das transações de aposta, usado pelo controller HTTP e pelo consumidor SQS.
 * Cada chamada é uma transação SQL: inbox + lock da wallet + transação + ledger + wallet + outbox.
 */
@Injectable()
export class WageringService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly config: AppConfig,
    private readonly metrics: Metrics,
  ) {}

  /**
   * Aplica uma transação de aposta exatamente uma vez.
   * Devolve null somente quando ctx.inbox está presente e essa mensagem já foi consumida.
   */
  async submit(command: SubmitWagerCommand, ctx: WagerContext): Promise<WagerResult | null> {
    const source: Source = ctx.inbox ? 'sqs' : 'http';
    const stopTimer = this.metrics.processingDuration.startTimer({ source });
    const { idempotencyKey } = command;
    const { hash, build } = prepare(command, ctx);
    build(new Date()); // valida o formato do comando antes de abrir uma transação

    try {
      const result = await this.withRetry(() =>
        this.uow.run(async (store) => {
          const now = new Date();
          const inbox = ctx.inbox && InboxMessage.receive({ ...ctx.inbox, payloadHash: hash, receivedAt: now });
          if (inbox && !(await store.claimInbox(inbox))) {
            return null;
          }

          const wallet = await store.lockWallet(command.walletId);
          if (!wallet) {
            throw new NotFoundError(`wallet ${command.walletId} não encontrada`);
          }

          const existing =
            (await store.findTransactionByIdempotencyKey(idempotencyKey)) ??
            (await store.findTransactionByExternalId(command.providerId, command.externalTransactionId));

          let result: WagerResult;
          if (existing) {
            if (existing.idempotencyKey !== idempotencyKey || !existing.matchesPayload(hash)) {
              throw new IdempotencyConflictError(
                `a idempotency key ${idempotencyKey} / transação ${command.externalTransactionId} já foi usada com outro payload`,
              );
            }
            result = { transaction: existing, idempotentReplay: true };
          } else {
            const transaction = build(now);
            await this.applyAndPersist(store, wallet, transaction, ctx.causationId, now);
            result = { transaction, idempotentReplay: false };
          }

          if (inbox) {
            inbox.markProcessed(now);
            await store.markInboxProcessed(inbox);
          }
          return result;
        }),
      );

      if (!result) {
        this.metrics.duplicates.inc({ source: 'sqs-inbox' });
      } else if (result.idempotentReplay) {
        this.metrics.duplicates.inc({ source: 'idempotency-key' });
      } else {
        this.recordOutcome(result.transaction, source);
      }
      return result;
    } catch (error) {
      if (error instanceof IdempotencyConflictError) this.metrics.idempotencyConflicts.inc();
      throw error;
    } finally {
      stopTimer();
    }
  }

  /**
   * Reavalia as transações PENDING_REFERENCE vencidas. Seguro com várias instâncias executando:
   * cada transação é rechecada sob o lock da sua wallet, então só uma instância age sobre ela.
   */
  async resolveDuePendingReferences(limit: number): Promise<number> {
    const due = await this.uow.run((store) => store.findDuePendingReferences(new Date(), limit));
    for (const { id, walletId } of due) {
      const transaction = await this.withRetry(() =>
        this.uow.run(async (store) => {
          const now = new Date();
          const wallet = await store.lockWallet(walletId);
          const tx = await store.findTransactionById(id);
          const stillDue =
            tx?.status === WagerTransactionStatus.PendingReference && (!tx.nextAttemptAt || tx.nextAttemptAt <= now);
          if (!wallet || !tx || !stillDue) return null;
          await this.applyAndPersist(store, wallet, tx, tx.id, now);
          return tx;
        }),
      );
      if (transaction) {
        this.metrics.retries.inc({ reason: 'pending_reference' });
        if (transaction.isTerminal()) this.recordOutcome(transaction, 'worker');
      }
    }
    return due.length;
  }

  /**
   * Registra uma falha permanente de infraestrutura (FAILED, terminal e auditável) depois que o consumidor desistiu.
   * Melhor esforço: não faz nada se a wallet não existir ou se a transação já estiver registrada.
   */
  async recordFailure(command: SubmitWagerCommand, ctx: WagerContext): Promise<WagerTransaction | null> {
    const { idempotencyKey } = command;
    const { hash, build } = prepare(command, ctx);
    return this.uow.run(async (store) => {
      const now = new Date();
      const inbox = ctx.inbox && InboxMessage.receive({ ...ctx.inbox, payloadHash: hash, receivedAt: now });
      if (inbox && !(await store.claimInbox(inbox))) return null;
      const wallet = await store.lockWallet(command.walletId);
      if (!wallet) return null;
      const existing =
        (await store.findTransactionByIdempotencyKey(idempotencyKey)) ??
        (await store.findTransactionByExternalId(command.providerId, command.externalTransactionId));
      if (existing) return existing;

      const tx = build(now);
      tx.fail(FailureCode.ProcessingFailed, wallet.balance, now);
      await store.saveTransaction(tx);
      await store.enqueueEvents([
        WagerTransactionFailed.from(tx, { correlationId: tx.correlationId, causationId: ctx.causationId, occurredAt: now }),
      ]);
      if (inbox) {
        inbox.markProcessed(now);
        await store.markInboxProcessed(inbox);
      }
      return tx;
    });
  }

  async getTransaction(id: string): Promise<WagerTransaction> {
    const tx = await this.uow.run((store) => store.findTransactionById(id));
    if (!tx) throw new NotFoundError(`transação ${id} não encontrada`);
    return tx;
  }

  async getTransactionByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction> {
    const tx = await this.uow.run((store) => store.findTransactionByExternalId(providerId, externalTransactionId));
    if (!tx) throw new NotFoundError(`transação ${providerId}/${externalTransactionId} não encontrada`);
    return tx;
  }

  private async applyAndPersist(
    store: WageringStore,
    wallet: Wallet,
    tx: WagerTransaction,
    causationId: string | undefined,
    now: Date,
  ): Promise<void> {
    addLogContext({ transactionId: tx.id, walletId: tx.walletId, providerId: tx.providerId });

    const reference = tx.referenceExternalTransactionId
      ? await store.findTransactionByExternalId(tx.providerId, tx.referenceExternalTransactionId)
      : null;
    const referenceAlreadyReversed =
      reference !== null && tx.isReversal() ? await store.hasProcessedReversal(reference.id) : false;

    const outcome = processWager({
      wallet,
      transaction: tx,
      reference,
      referenceAlreadyReversed,
      retryPolicy: this.config.referenceRetry,
      now,
    });

    const eventCtx: EventContext = { correlationId: tx.correlationId, causationId, occurredAt: now };
    const events: IntegrationEvent<unknown>[] = [];
    switch (outcome.type) {
      case 'PROCESSED':
        events.push(WagerTransactionProcessed.from(tx, eventCtx));
        if (outcome.ledgerEntry) {
          await store.updateWallet(wallet);
          await store.appendLedgerEntry(outcome.ledgerEntry);
          events.push(WalletBalanceChanged.from(wallet, outcome.ledgerEntry, eventCtx));
        }
        break;
      case 'REJECTED':
        events.push(WagerTransactionRejected.from(tx, eventCtx));
        break;
      case 'PENDING_REFERENCE':
        if (outcome.firstTime) events.push(WagerTransactionPendingReference.from(tx, eventCtx));
        break;
    }

    await store.saveTransaction(tx);
    await store.enqueueEvents(events);
    if (tx.isTerminal()) {
      await store.wakeTransactionsWaitingOn(tx.providerId, tx.externalTransactionId, now);
    }
  }

  private recordOutcome(tx: WagerTransaction, source: Source | 'worker'): void {
    this.metrics.transactions.inc({ kind: tx.kind, status: tx.status, source });
    logger.info(
      { transactionId: tx.id, walletId: tx.walletId, providerId: tx.providerId, kind: tx.kind, status: tx.status, failureCode: tx.failureCode },
      'transação de aposta decidida',
    );
  }

  private withRetry<T>(work: () => Promise<T>): Promise<T> {
    return retryOnConflict(work, () => {
      this.metrics.lockConflicts.inc();
      this.metrics.retries.inc({ reason: 'concurrency_conflict' });
    });
  }
}

function prepare(command: SubmitWagerCommand, ctx: WagerContext) {
  const { idempotencyKey, ...payload } = command;
  const money = Money.from(command.money);
  const hash = payloadHash(payload, money.toJSON());
  const build = (now: Date) =>
    WagerTransaction.create({
      id: newId(),
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      idempotencyKey,
      payloadHash: hash,
      correlationId: ctx.correlationId,
      walletId: command.walletId,
      playerId: command.playerId,
      roundId: command.roundId,
      gameId: command.gameId,
      kind: command.kind as WagerTransactionKind,
      money,
      referenceExternalTransactionId: command.referenceExternalTransactionId,
      createdAt: now,
    });
  return { hash, build };
}
