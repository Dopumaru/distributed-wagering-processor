import type { ReconciliationResult } from '../application/wallet.service';
import type { WagerResult } from '../application/wagering.service';
import type { Wallet } from '../domain/wallet';
import { type WagerTransaction, WagerTransactionStatus } from '../domain/wager-transaction';
import type { WalletLedgerEntry } from '../domain/wallet-ledger-entry';

export const walletView = (w: Wallet) => ({
  id: w.id,
  playerId: w.playerId,
  balance: w.balance.toJSON(),
  version: w.version,
});

export const submitView = ({ transaction: t, idempotentReplay }: WagerResult) => ({
  transactionId: t.id,
  status: t.status,
  balance: t.resultBalance?.toJSON(),
  idempotentReplay,
  ...(t.failureCode && { failureCode: t.failureCode }),
});

export function submitStatus(t: WagerTransaction): number {
  switch (t.status) {
    case WagerTransactionStatus.Processed:
      return 200;
    case WagerTransactionStatus.PendingReference:
    case WagerTransactionStatus.Pending:
      return 202;
    default:
      return 422;
  }
}

export const transactionView = (t: WagerTransaction) => ({
  transactionId: t.id,
  providerId: t.providerId,
  externalTransactionId: t.externalTransactionId,
  walletId: t.walletId,
  playerId: t.playerId,
  roundId: t.roundId,
  gameId: t.gameId,
  kind: t.kind,
  money: t.money.toJSON(),
  status: t.status,
  failureCode: t.failureCode ?? null,
  referenceExternalTransactionId: t.referenceExternalTransactionId ?? null,
  referenceTransactionId: t.referenceTransactionId ?? null,
  balance: t.resultBalance?.toJSON(),
  createdAt: t.createdAt.toISOString(),
  processedAt: t.processedAt?.toISOString() ?? null,
});

export const ledgerEntryView = (e: WalletLedgerEntry) => ({
  id: e.id,
  transactionId: e.transactionId,
  walletVersion: e.walletVersion,
  direction: e.direction,
  money: e.money.toJSON(),
  balanceBefore: e.balanceBefore.toJSON(),
  balanceAfter: e.balanceAfter.toJSON(),
  createdAt: e.createdAt.toISOString(),
});

export const reconciliationView = (r: ReconciliationResult) => ({
  walletId: r.walletId,
  storedBalance: r.storedBalance.toJSON(),
  calculatedBalance: r.calculatedBalance.toJSON(),
  difference: r.difference.toJSON(),
  consistent: r.consistent,
  checkedEntries: r.checkedEntries,
});
