import { CurrencyMismatchError, InsufficientFundsError, InvalidMoneyError } from './errors';
import { newId } from './ids';
import { Money } from './money';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry';

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Aggregate root. A única forma de mudar o saldo é debit/credit, e cada um devolve
 * o lançamento de ledger que descreve exatamente aquela mudança: saldo e ledger não têm como divergir.
 */
export class Wallet {
  private constructor(
    readonly id: string,
    readonly playerId: string,
    readonly currency: string,
    private _balance: Money,
    private _version: number,
    readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  /**
   * Abre a wallet na versão 1. Um saldo inicial positivo é aplicado como crédito
   * (o lançamento OPENING); saldo zero não gera lançamento.
   */
  static open(props: {
    id: string;
    playerId: string;
    initialBalance: Money;
    openingTransactionId: string;
    now: Date;
  }): { wallet: Wallet; openingEntry: WalletLedgerEntry | null } {
    const { initialBalance, now } = props;
    if (initialBalance.isNegative()) {
      throw new InvalidMoneyError('o saldo inicial não pode ser negativo');
    }
    const wallet = new Wallet(
      props.id,
      props.playerId,
      initialBalance.currency,
      Money.zero(initialBalance.currency),
      0,
      now,
      now,
    );
    if (initialBalance.isZero()) {
      wallet._version = 1;
      return { wallet, openingEntry: null };
    }
    const openingEntry = wallet.credit(initialBalance, props.openingTransactionId, now);
    return { wallet, openingEntry };
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  canDebit(money: Money): boolean {
    this.assertSameCurrency(money);
    return !this._balance.isLessThan(money);
  }

  debit(money: Money, transactionId: string, at: Date): WalletLedgerEntry {
    if (!this.canDebit(money)) {
      throw new InsufficientFundsError(`não é possível debitar ${money} da wallet ${this.id}`);
    }
    return this.move(LedgerDirection.Debit, money, transactionId, at);
  }

  credit(money: Money, transactionId: string, at: Date): WalletLedgerEntry {
    return this.move(LedgerDirection.Credit, money, transactionId, at);
  }

  apply(direction: LedgerDirection, money: Money, transactionId: string, at: Date): WalletLedgerEntry {
    return direction === LedgerDirection.Debit
      ? this.debit(money, transactionId, at)
      : this.credit(money, transactionId, at);
  }

  private move(direction: LedgerDirection, money: Money, transactionId: string, at: Date): WalletLedgerEntry {
    this.assertSameCurrency(money);
    const before = this._balance;
    const after = direction === LedgerDirection.Credit ? before.add(money) : before.subtract(money);
    const entry = WalletLedgerEntry.create({
      id: newId(),
      walletId: this.id,
      transactionId,
      walletVersion: this._version + 1,
      direction,
      money,
      balanceBefore: before,
      balanceAfter: after,
      createdAt: at,
    });
    this._balance = after;
    this._version = entry.walletVersion;
    this._updatedAt = at;
    return entry;
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new CurrencyMismatchError(`a wallet ${this.id} é ${this.currency}, recebido ${money.currency}`);
    }
  }
}
