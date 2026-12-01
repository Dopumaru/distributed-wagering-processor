import { LockMode } from '@mikro-orm/core';
import type { EntityManager } from '@mikro-orm/postgresql';
import type { WageringStore } from '../../application/ports';
import type { IntegrationEvent } from '../../domain/events';
import type { InboxMessage } from '../../domain/inbox-message';
import { Money } from '../../domain/money';
import { OutboxMessage } from '../../domain/outbox-message';
import type { Wallet } from '../../domain/wallet';
import {
  type WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/wager-transaction';
import type { WalletLedgerEntry } from '../../domain/wallet-ledger-entry';
import {
  ledgerEntryRecord,
  outboxRecord,
  toLedgerEntry,
  toTransaction,
  toWallet,
  transactionRecord,
  walletRecord,
} from './mappers';
import {
  LedgerEntrySchema,
  OutboxSchema,
  type WagerTransactionRecord,
  WagerTransactionSchema,
  type WalletRecord,
  WalletSchema,
} from './records';

/**
 * WageringStore apoiado num EntityManager transacional do MikroORM.
 * As alterações são rastreadas pelo Unit of Work e gravadas num único flush, no commit.
 * As FKs entre as tabelas são DEFERRABLE, então a ordem dos inserts dentro do flush não importa.
 */
export class MikroOrmWageringStore implements WageringStore {
  constructor(private readonly em: EntityManager) {}

  async claimInbox(message: InboxMessage): Promise<boolean> {
    // Duplicatas concorrentes esperam na chave primária até a primeira fazer commit e então não inserem nada.
    const rows = await this.em.execute(
      `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING message_id`,
      [message.consumerName, message.messageId, message.payloadHash, message.receivedAt],
    );
    return rows.length === 1;
  }

  async markInboxProcessed(message: InboxMessage): Promise<void> {
    await this.em.execute(
      'UPDATE inbox_messages SET processed_at = ? WHERE consumer_name = ? AND message_id = ?',
      [message.processedAt, message.consumerName, message.messageId],
    );
  }

  async lockWallet(walletId: string): Promise<Wallet | null> {
    const record = await this.em.findOne(WalletSchema, { id: walletId }, { lockMode: LockMode.PESSIMISTIC_WRITE });
    return record && toWallet(record);
  }

  async findWallet(walletId: string): Promise<Wallet | null> {
    const record = await this.em.findOne(WalletSchema, { id: walletId });
    return record && toWallet(record);
  }

  async insertWallet(wallet: Wallet): Promise<void> {
    this.em.persist(this.em.create(WalletSchema, walletRecord(wallet)));
  }

  async updateWallet(wallet: Wallet): Promise<void> {
    const managed = this.managed<WalletRecord>(WalletSchema.meta.className, wallet.id);
    this.em.assign(managed, walletRecord(wallet));
  }

  async findTransactionById(id: string): Promise<WagerTransaction | null> {
    const record = await this.em.findOne(WagerTransactionSchema, { id });
    return record && toTransaction(record);
  }

  async findTransactionByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | null> {
    const record = await this.em.findOne(WagerTransactionSchema, { idempotencyKey });
    return record && toTransaction(record);
  }

  async findTransactionByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | null> {
    const record = await this.em.findOne(WagerTransactionSchema, { providerId, externalTransactionId });
    return record && toTransaction(record);
  }

  async hasProcessedReversal(referenceTransactionId: string): Promise<boolean> {
    const count = await this.em.count(WagerTransactionSchema, {
      referenceTransactionId,
      kind: { $in: [WagerTransactionKind.Refund, WagerTransactionKind.Rollback] },
      status: WagerTransactionStatus.Processed,
    });
    return count > 0;
  }

  async saveTransaction(transaction: WagerTransaction): Promise<void> {
    const data = transactionRecord(transaction, new Date());
    const managed = this.em
      .getUnitOfWork()
      .getById<WagerTransactionRecord>(WagerTransactionSchema.meta.className, transaction.id);
    if (managed) {
      this.em.assign(managed, data);
    } else {
      this.em.persist(this.em.create(WagerTransactionSchema, data));
    }
  }

  async wakeTransactionsWaitingOn(providerId: string, externalTransactionId: string, now: Date): Promise<void> {
    await this.em.nativeUpdate(
      WagerTransactionSchema,
      { status: WagerTransactionStatus.PendingReference, providerId, referenceExternalTransactionId: externalTransactionId },
      { nextAttemptAt: now },
    );
  }

  async findDuePendingReferences(now: Date, limit: number): Promise<Array<{ id: string; walletId: string }>> {
    const rows = await this.em.find(
      WagerTransactionSchema,
      { status: WagerTransactionStatus.PendingReference, nextAttemptAt: { $lte: now } },
      { fields: ['id', 'walletId'], orderBy: { nextAttemptAt: 'asc' }, limit },
    );
    return rows.map((r) => ({ id: r.id, walletId: r.walletId }));
  }

  async appendLedgerEntry(entry: WalletLedgerEntry): Promise<void> {
    this.em.persist(this.em.create(LedgerEntrySchema, ledgerEntryRecord(entry)));
  }

  async listLedger(walletId: string, afterVersion: number, limit: number): Promise<WalletLedgerEntry[]> {
    const rows = await this.em.find(
      LedgerEntrySchema,
      { walletId, walletVersion: { $gt: afterVersion } },
      { orderBy: { walletVersion: 'asc' }, limit },
    );
    return rows.map(toLedgerEntry);
  }

  async sumLedger(walletId: string, currency: string): Promise<{ balance: Money; entries: number }> {
    const [row] = await this.em.execute<Array<{ balance: string; entries: number }>>(
      `SELECT COALESCE(SUM(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END), 0)::text AS balance,
              COUNT(*)::int AS entries
         FROM wallet_ledger_entries WHERE wallet_id = ?`,
      [walletId],
    );
    return { balance: Money.fromStorage(row?.balance ?? '0', currency), entries: row?.entries ?? 0 };
  }

  async enqueueEvents(events: ReadonlyArray<IntegrationEvent<unknown>>): Promise<void> {
    for (const event of events) {
      this.em.persist(this.em.create(OutboxSchema, outboxRecord(OutboxMessage.enqueue(event))));
    }
  }

  private managed<T extends object>(entityName: string, id: string): T {
    const entity = this.em.getUnitOfWork().getById<T>(entityName, id as never);
    if (!entity) {
      throw new Error(`${entityName} ${id} precisa ser carregado nesta unidade de trabalho antes de ser atualizado`);
    }
    return entity;
  }
}
