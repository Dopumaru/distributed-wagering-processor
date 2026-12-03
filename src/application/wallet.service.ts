import { Injectable } from '@nestjs/common';
import { WagerTransactionProcessed, WalletBalanceChanged } from '../domain/events';
import { newId } from '../domain/ids';
import { Money } from '../domain/money';
import { Wallet } from '../domain/wallet';
import { WagerTransaction } from '../domain/wager-transaction';
import type { WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import { logger } from '../observability/logger';
import { Metrics } from '../observability/metrics';
import { type CreateWalletCommand, canonicalJson, sha256 } from './commands';
import { NotFoundError, UniqueConstraintError, ValidationError, WalletAlreadyExistsError } from './errors';
import { Constraints, UnitOfWork } from './ports';

export interface LedgerPage {
  items: WalletLedgerEntry[];
  nextCursor: string | null;
}

export interface ReconciliationResult {
  walletId: string;
  storedBalance: Money;
  calculatedBalance: Money;
  difference: Money;
  consistent: boolean;
  checkedEntries: number;
}

@Injectable()
export class WalletService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly metrics: Metrics,
  ) {}

  async create(command: CreateWalletCommand, correlationId: string): Promise<Wallet> {
    const initialBalance = Money.from(command.initialBalance);
    const walletId = newId();
    try {
      return await this.uow.run(async (store) => {
        const now = new Date();
        const openingTransactionId = newId();
        const { wallet, openingEntry } = Wallet.open({
          id: walletId,
          playerId: command.playerId,
          initialBalance,
          openingTransactionId,
          now,
        });
        await store.insertWallet(wallet);

        if (openingEntry) {
          const opening = WagerTransaction.opening({
            id: openingTransactionId,
            walletId,
            playerId: command.playerId,
            money: initialBalance,
            payloadHash: sha256(canonicalJson({ walletId, playerId: command.playerId, initialBalance: initialBalance.toJSON() })),
            correlationId,
            createdAt: now,
          });
          opening.markProcessed(undefined, wallet.balance, now);
          await store.saveTransaction(opening);
          await store.appendLedgerEntry(openingEntry);
          const ctx = { correlationId, occurredAt: now };
          await store.enqueueEvents([
            WagerTransactionProcessed.from(opening, ctx),
            WalletBalanceChanged.from(wallet, openingEntry, ctx),
          ]);
        }
        return wallet;
      });
    } catch (error) {
      if (error instanceof UniqueConstraintError && error.constraint === Constraints.walletPerPlayerAndCurrency) {
        throw new WalletAlreadyExistsError(
          `o player ${command.playerId} já tem uma wallet em ${initialBalance.currency}`,
        );
      }
      throw error;
    }
  }

  async get(walletId: string): Promise<Wallet> {
    const wallet = await this.uow.run((store) => store.findWallet(walletId));
    if (!wallet) throw new NotFoundError(`wallet ${walletId} não encontrada`);
    return wallet;
  }

  /** Paginação por keyset em walletVersion: estável com inserções concorrentes; o cursor é opaco para o cliente. */
  async ledger(walletId: string, cursor: string | undefined, limit: number): Promise<LedgerPage> {
    const afterVersion = cursor === undefined ? 0 : decodeCursor(cursor);
    return this.uow.run(async (store) => {
      if (!(await store.findWallet(walletId))) throw new NotFoundError(`wallet ${walletId} não encontrada`);
      const rows = await store.listLedger(walletId, afterVersion, limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.walletVersion) : null };
    });
  }

  /**
   * Compara o saldo materializado com o saldo reconstruído pelo ledger, no mesmo snapshot.
   * Nunca corrige nada: a divergência é registrada em log, contabilizada em métrica e informada na resposta.
   */
  async reconcile(walletId: string): Promise<ReconciliationResult> {
    const result = await this.uow.run(async (store) => {
      const wallet = await store.findWallet(walletId);
      if (!wallet) throw new NotFoundError(`wallet ${walletId} não encontrada`);
      const { balance, entries } = await store.sumLedger(walletId, wallet.currency);
      const difference = wallet.balance.subtract(balance);
      return {
        walletId,
        storedBalance: wallet.balance,
        calculatedBalance: balance,
        difference,
        consistent: difference.isZero(),
        checkedEntries: entries,
      };
    }, 'REPEATABLE_READ');

    if (!result.consistent) {
      this.metrics.reconciliationDivergences.inc();
      logger.error(
        { walletId, checkedEntries: result.checkedEntries },
        'divergência de reconciliação detectada',
      );
    }
    return result;
  }
}

function encodeCursor(walletVersion: number): string {
  return Buffer.from(JSON.stringify({ v: walletVersion })).toString('base64url');
}

function decodeCursor(cursor: string): number {
  let version: unknown;
  try {
    version = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')).v;
  } catch {
    version = undefined;
  }
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
    throw new ValidationError('cursor inválido');
  }
  return version;
}
