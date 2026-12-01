import type { IntegrationEvent } from '../domain/events';
import type { InboxMessage } from '../domain/inbox-message';
import type { Money } from '../domain/money';
import type { Wallet } from '../domain/wallet';
import type { WagerTransaction } from '../domain/wager-transaction';
import type { WalletLedgerEntry } from '../domain/wallet-ledger-entry';

/**
 * Tudo o que um caso de uso pode ler ou escrever, no escopo de UMA transação SQL.
 * As escritas ficam visíveis de forma atômica quando UnitOfWork.run() faz commit.
 */
export interface WageringStore {
  /** Insere a linha do inbox; false se (consumerName, messageId) já existia (entrega duplicada). */
  claimInbox(message: InboxMessage): Promise<boolean>;
  markInboxProcessed(message: InboxMessage): Promise<void>;

  /** SELECT ... FOR UPDATE: serializa todas as operações nesta wallet até o commit. */
  lockWallet(walletId: string): Promise<Wallet | null>;
  findWallet(walletId: string): Promise<Wallet | null>;
  insertWallet(wallet: Wallet): Promise<void>;
  updateWallet(wallet: Wallet): Promise<void>;

  findTransactionById(id: string): Promise<WagerTransaction | null>;
  findTransactionByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | null>;
  findTransactionByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | null>;
  hasProcessedReversal(referenceTransactionId: string): Promise<boolean>;
  saveTransaction(transaction: WagerTransaction): Promise<void>;
  /** Torna imediatamente vencidas as transações PENDING_REFERENCE que aguardam esta transação do provedor. */
  wakeTransactionsWaitingOn(providerId: string, externalTransactionId: string, now: Date): Promise<void>;
  findDuePendingReferences(now: Date, limit: number): Promise<Array<{ id: string; walletId: string }>>;

  appendLedgerEntry(entry: WalletLedgerEntry): Promise<void>;
  listLedger(walletId: string, afterVersion: number, limit: number): Promise<WalletLedgerEntry[]>;
  sumLedger(walletId: string, currency: string): Promise<{ balance: Money; entries: number }>;

  enqueueEvents(events: ReadonlyArray<IntegrationEvent<unknown>>): Promise<void>;
}

export type IsolationLevel = 'READ_COMMITTED' | 'REPEATABLE_READ';

export const Constraints = {
  walletPerPlayerAndCurrency: 'wallets_player_currency_uq',
} as const;

export abstract class UnitOfWork {
  abstract run<T>(work: (store: WageringStore) => Promise<T>, isolation?: IsolationLevel): Promise<T>;
}
