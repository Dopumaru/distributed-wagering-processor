import type { FailureCode } from '../../domain/failure-code';
import { OutboxMessage } from '../../domain/outbox-message';
import { Money } from '../../domain/money';
import { Wallet } from '../../domain/wallet';
import {
  WagerTransaction,
  type WagerTransactionKind,
  type WagerTransactionStatus,
} from '../../domain/wager-transaction';
import { type LedgerDirection, WalletLedgerEntry } from '../../domain/wallet-ledger-entry';
import type { LedgerEntryRecord, OutboxRecord, WagerTransactionRecord, WalletRecord } from './records';

export function toWallet(r: WalletRecord): Wallet {
  return Wallet.rehydrate({
    id: r.id,
    playerId: r.playerId,
    currency: r.currency,
    balance: Money.fromStorage(r.balance, r.currency),
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  });
}

export function walletRecord(w: Wallet): WalletRecord {
  return {
    id: w.id,
    playerId: w.playerId,
    currency: w.currency,
    balance: w.balance.amount,
    version: w.version,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

export function toTransaction(r: WagerTransactionRecord): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: r.id,
    providerId: r.providerId,
    externalTransactionId: r.externalTransactionId,
    idempotencyKey: r.idempotencyKey,
    payloadHash: r.payloadHash,
    correlationId: r.correlationId,
    walletId: r.walletId,
    playerId: r.playerId,
    roundId: r.roundId,
    gameId: r.gameId,
    kind: r.kind as WagerTransactionKind,
    money: Money.fromStorage(r.amount, r.currency),
    referenceExternalTransactionId: r.referenceExternalTransactionId ?? undefined,
    createdAt: r.createdAt,
    status: r.status as WagerTransactionStatus,
    referenceTransactionId: r.referenceTransactionId ?? undefined,
    failureCode: (r.failureCode ?? undefined) as FailureCode | undefined,
    resultBalance: Money.fromStorage(r.resultBalance, r.currency),
    referenceAttempts: r.referenceAttempts,
    nextAttemptAt: r.nextAttemptAt ?? undefined,
    processedAt: r.processedAt ?? undefined,
  });
}

export function transactionRecord(t: WagerTransaction, now: Date): WagerTransactionRecord {
  if (!t.resultBalance) {
    throw new Error(`a transação ${t.id} não pode ser persistida antes de uma decisão`);
  }
  return {
    id: t.id,
    providerId: t.providerId,
    externalTransactionId: t.externalTransactionId,
    idempotencyKey: t.idempotencyKey,
    payloadHash: t.payloadHash,
    correlationId: t.correlationId,
    walletId: t.walletId,
    playerId: t.playerId,
    roundId: t.roundId,
    gameId: t.gameId,
    kind: t.kind,
    amount: t.money.amount,
    currency: t.money.currency,
    referenceExternalTransactionId: t.referenceExternalTransactionId ?? null,
    referenceTransactionId: t.referenceTransactionId ?? null,
    status: t.status,
    failureCode: t.failureCode ?? null,
    resultBalance: t.resultBalance.amount,
    referenceAttempts: t.referenceAttempts,
    nextAttemptAt: t.nextAttemptAt ?? null,
    createdAt: t.createdAt,
    updatedAt: now,
    processedAt: t.processedAt ?? null,
  };
}

export function toLedgerEntry(r: LedgerEntryRecord): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({
    id: r.id,
    walletId: r.walletId,
    transactionId: r.transactionId,
    walletVersion: r.walletVersion,
    direction: r.direction as LedgerDirection,
    money: Money.fromStorage(r.amount, r.currency),
    balanceBefore: Money.fromStorage(r.balanceBefore, r.currency),
    balanceAfter: Money.fromStorage(r.balanceAfter, r.currency),
    createdAt: r.createdAt,
  });
}

export function ledgerEntryRecord(e: WalletLedgerEntry): LedgerEntryRecord {
  return {
    id: e.id,
    walletId: e.walletId,
    transactionId: e.transactionId,
    walletVersion: e.walletVersion,
    direction: e.direction,
    amount: e.money.amount,
    currency: e.money.currency,
    balanceBefore: e.balanceBefore.amount,
    balanceAfter: e.balanceAfter.amount,
    createdAt: e.createdAt,
  };
}

export function toOutboxMessage(r: OutboxRecord): OutboxMessage {
  return OutboxMessage.rehydrate({
    id: r.id,
    aggregateId: r.aggregateId,
    eventType: r.eventType,
    payload: r.payload,
    occurredAt: r.occurredAt,
    attempts: r.attempts,
    nextAttemptAt: r.nextAttemptAt ?? undefined,
    publishedAt: r.publishedAt ?? undefined,
  });
}

export function outboxRecord(m: OutboxMessage): OutboxRecord {
  return {
    id: m.id,
    aggregateId: m.aggregateId,
    eventType: m.eventType,
    payload: { ...m.payload },
    occurredAt: m.occurredAt,
    attempts: m.attempts,
    nextAttemptAt: m.nextAttemptAt ?? null,
    publishedAt: m.publishedAt ?? null,
  };
}
