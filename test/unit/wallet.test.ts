import { describe, expect, test } from 'bun:test';
import { CurrencyMismatchError, InsufficientFundsError, LedgerInvariantError } from '../../src/domain/errors';
import { newId } from '../../src/domain/ids';
import { Money } from '../../src/domain/money';
import { Wallet } from '../../src/domain/wallet';
import { LedgerDirection, WalletLedgerEntry } from '../../src/domain/wallet-ledger-entry';
import { NOW, brl, openWallet } from './fixtures';

describe('Wallet', () => {
  test('abrir com saldo positivo gera versão 1 e um lançamento CREDIT correspondente', () => {
    const openingTransactionId = newId();
    const { wallet, openingEntry } = Wallet.open({
      id: newId(),
      playerId: newId(),
      initialBalance: brl('1000.00'),
      openingTransactionId,
      now: NOW,
    });
    expect(wallet.version).toBe(1);
    expect(wallet.balance.amount).toBe('1000.00');
    expect(openingEntry?.direction).toBe(LedgerDirection.Credit);
    expect(openingEntry?.transactionId).toBe(openingTransactionId);
    expect(openingEntry?.walletVersion).toBe(1);
    expect(openingEntry?.balanceBefore.amount).toBe('0.00');
    expect(openingEntry?.balanceAfter.amount).toBe('1000.00');
  });

  test('abrir com saldo zero gera versão 1 e nenhum lançamento', () => {
    const { wallet, openingEntry } = Wallet.open({
      id: newId(),
      playerId: newId(),
      initialBalance: brl('0.00'),
      openingTransactionId: newId(),
      now: NOW,
    });
    expect(wallet.version).toBe(1);
    expect(openingEntry).toBeNull();
  });

  test('toda mudança de saldo devolve um lançamento balanceado e incrementa a versão em um', () => {
    const wallet = openWallet('100.00');
    const debit = wallet.debit(brl('30.00'), newId(), NOW);
    expect(wallet.balance.amount).toBe('70.00');
    expect(wallet.version).toBe(2);
    expect(debit.walletVersion).toBe(2);
    expect(debit.isBalanced()).toBe(true);

    const credit = wallet.credit(brl('5.50'), newId(), NOW);
    expect(wallet.balance.amount).toBe('75.50');
    expect(wallet.version).toBe(3);
    expect(credit.balanceBefore.amount).toBe('70.00');
    expect(credit.balanceAfter.amount).toBe('75.50');
  });

  test('o saldo nunca fica negativo', () => {
    const wallet = openWallet('10.00');
    expect(wallet.canDebit(brl('10.01'))).toBe(false);
    expect(() => wallet.debit(brl('10.01'), newId(), NOW)).toThrow(InsufficientFundsError);
    expect(wallet.balance.amount).toBe('10.00');
    expect(wallet.version).toBe(1);
    wallet.debit(brl('10.00'), newId(), NOW);
    expect(wallet.balance.isZero()).toBe(true);
  });

  test('rejeita movimentações em outra moeda', () => {
    const wallet = openWallet('10.00');
    const usd = Money.from({ amount: '1.00', currency: 'USD' });
    expect(() => wallet.credit(usd, newId(), NOW)).toThrow(CurrencyMismatchError);
    expect(() => wallet.debit(usd, newId(), NOW)).toThrow(CurrencyMismatchError);
  });

  test('rejeita movimentações de valor zero (sem lançamentos vazios)', () => {
    const wallet = openWallet('10.00');
    expect(() => wallet.credit(brl('0.00'), newId(), NOW)).toThrow(LedgerInvariantError);
    expect(wallet.version).toBe(1);
  });
});

describe('WalletLedgerEntry', () => {
  const base = {
    id: newId(),
    walletId: newId(),
    transactionId: newId(),
    walletVersion: 2,
    direction: LedgerDirection.Debit,
    money: brl('10.00'),
    balanceBefore: brl('50.00'),
    balanceAfter: brl('40.00'),
    createdAt: NOW,
  };

  test('valida a aritmética na factory', () => {
    expect(WalletLedgerEntry.create(base).isBalanced()).toBe(true);
    expect(() => WalletLedgerEntry.create({ ...base, balanceAfter: brl('41.00') })).toThrow(LedgerInvariantError);
  });

  test('é estruturalmente imutável', () => {
    const entry = WalletLedgerEntry.create(base);
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => {
      (entry as unknown as { walletVersion: number }).walletVersion = 99;
    }).toThrow();
  });
});
