import { InvalidTransactionStateError } from './errors';
import { FailureCode } from './failure-code';
import type { Wallet } from './wallet';
import { type ReferenceRetryPolicy, type WagerTransaction } from './wager-transaction';
import { LedgerDirection, type WalletLedgerEntry } from './wallet-ledger-entry';

export interface ProcessWagerInput {
  wallet: Wallet;
  transaction: WagerTransaction;
  reference: WagerTransaction | null;
  referenceAlreadyReversed: boolean;
  retryPolicy: ReferenceRetryPolicy;
  now: Date;
}

export type ProcessWagerOutcome =
  | { type: 'PROCESSED'; ledgerEntry: WalletLedgerEntry | null }
  | { type: 'REJECTED'; failureCode: FailureCode }
  | { type: 'PENDING_REFERENCE'; firstTime: boolean };

/**
 * Serviço de domínio puro: aplica as regras de negócio da seção 7 a uma wallet já travada.
 * Sem I/O. Quem chama persiste o que foi alterado (wallet, transação, lançamento do ledger).
 */
export function processWager(input: ProcessWagerInput): ProcessWagerOutcome {
  const { wallet, transaction: tx, now } = input;
  if (tx.walletId !== wallet.id) {
    throw new InvalidTransactionStateError(`a transação ${tx.id} não pertence à wallet ${wallet.id}`);
  }

  const reject = (failureCode: FailureCode): ProcessWagerOutcome => {
    tx.reject(failureCode, wallet.balance, now);
    return { type: 'REJECTED', failureCode };
  };

  if (tx.playerId !== wallet.playerId) return reject(FailureCode.WalletPlayerMismatch);
  if (tx.money.currency !== wallet.currency) return reject(FailureCode.CurrencyMismatch);

  const hasReference = tx.referenceExternalTransactionId !== undefined;
  const reference = hasReference ? input.reference : null;

  if (hasReference) {
    const check = tx.checkReference(reference);
    if (check.status === 'invalid') return reject(check.failureCode);
    if (check.status === 'wait') {
      if (tx.hasExhaustedReferenceRetries(input.retryPolicy)) {
        return reject(reference ? FailureCode.ReferenceNotProcessed : FailureCode.ReferenceNotFound);
      }
      const firstTime = !tx.referenceAttempts;
      tx.markPendingReference(wallet.balance, now, input.retryPolicy);
      return { type: 'PENDING_REFERENCE', firstTime };
    }
    if (tx.isReversal() && input.referenceAlreadyReversed) {
      return reject(FailureCode.ReferenceAlreadyReversed);
    }
  }

  if (!tx.affectsBalance()) {
    tx.markProcessed(reference?.id, wallet.balance, now);
    return { type: 'PROCESSED', ledgerEntry: null };
  }

  const direction = tx.ledgerDirectionFor(reference ?? undefined);
  if (direction === LedgerDirection.Debit && !wallet.canDebit(tx.money)) {
    return reject(tx.isReversal() ? FailureCode.ReversalInsufficientFunds : FailureCode.InsufficientFunds);
  }

  const ledgerEntry = wallet.apply(direction, tx.money, tx.id, now);
  tx.markProcessed(reference?.id, wallet.balance, now);
  return { type: 'PROCESSED', ledgerEntry };
}
