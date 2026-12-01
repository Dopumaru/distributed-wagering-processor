import { describe, expect, test } from 'bun:test';
import { InvalidTransactionStateError, InvalidWagerTransactionError } from '../../src/domain/errors';
import { FailureCode } from '../../src/domain/failure-code';
import { Money } from '../../src/domain/money';
import { type ProcessWagerOutcome, processWager } from '../../src/domain/wager-processor';
import type { Wallet } from '../../src/domain/wallet';
import {
  WagerTransaction,
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from '../../src/domain/wager-transaction';
import { LedgerDirection } from '../../src/domain/wallet-ledger-entry';
import { NOW, POLICY, brl, openWallet, wager } from './fixtures';

function run(
  wallet: Wallet,
  transaction: WagerTransaction,
  reference: WagerTransaction | null = null,
  referenceAlreadyReversed = false,
): ProcessWagerOutcome {
  return processWager({ wallet, transaction, reference, referenceAlreadyReversed, retryPolicy: POLICY, now: NOW });
}

function processedBet(wallet: Wallet, amount: string): WagerTransaction {
  const bet = wager(wallet, Kind.Bet, amount);
  run(wallet, bet);
  expect(bet.status).toBe(Status.Processed);
  return bet;
}

describe('BET', () => {
  test('debita a wallet e gera um lançamento DEBIT', () => {
    const wallet = openWallet('100.00');
    const bet = wager(wallet, Kind.Bet, '25.00');
    const outcome = run(wallet, bet);
    expect(outcome.type).toBe('PROCESSED');
    if (outcome.type !== 'PROCESSED') return;
    expect(outcome.ledgerEntry?.direction).toBe(LedgerDirection.Debit);
    expect(wallet.balance.amount).toBe('75.00');
    expect(bet.resultBalance?.amount).toBe('75.00');
    expect(bet.processedAt).toEqual(NOW);
  });

  test('é rejeitada com INSUFFICIENT_FUNDS e não altera a wallet', () => {
    const wallet = openWallet('100.00');
    const bet = wager(wallet, Kind.Bet, '100.01');
    expect(run(wallet, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.InsufficientFunds });
    expect(bet.status).toBe(Status.Rejected);
    expect(wallet.balance.amount).toBe('100.00');
    expect(wallet.version).toBe(1);
  });

  test('cenário da seção 8, em sequência: 100.00 e duas apostas de 80.00', () => {
    const wallet = openWallet('100.00');
    const first = wager(wallet, Kind.Bet, '80.00');
    const second = wager(wallet, Kind.Bet, '80.00');
    run(wallet, first);
    run(wallet, second);
    expect(first.status).toBe(Status.Processed);
    expect(second.status).toBe(Status.Rejected);
    expect(second.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(wallet.balance.amount).toBe('20.00');
  });
});

describe('WIN e LOSS', () => {
  test('WIN credita a wallet', () => {
    const wallet = openWallet('100.00');
    const outcome = run(wallet, wager(wallet, Kind.Win, '50.00'));
    expect(outcome.type === 'PROCESSED' && outcome.ledgerEntry?.direction).toBe(LedgerDirection.Credit);
    expect(wallet.balance.amount).toBe('150.00');
  });

  test('WIN pode referenciar a BET da mesma rodada', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '10.00');
    const win = wager(wallet, Kind.Win, '30.00', { referenceExternalTransactionId: bet.externalTransactionId });
    run(wallet, win, bet);
    expect(win.status).toBe(Status.Processed);
    expect(win.referenceTransactionId).toBe(bet.id);
    expect(wallet.balance.amount).toBe('120.00');
  });

  test('LOSS é processada sem mover o saldo nem gerar lançamento', () => {
    const wallet = openWallet('100.00');
    const loss = wager(wallet, Kind.Loss, '0.00');
    expect(run(wallet, loss)).toEqual({ type: 'PROCESSED', ledgerEntry: null });
    expect(loss.status).toBe(Status.Processed);
    expect(loss.affectsBalance()).toBe(false);
    expect(wallet.version).toBe(1);
    expect(wallet.balance.amount).toBe('100.00');
  });
});

describe('REFUND', () => {
  test('devolve o valor de uma BET processada', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '40.00');
    const refund = wager(wallet, Kind.Refund, '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    const outcome = run(wallet, refund, bet);
    expect(outcome.type === 'PROCESSED' && outcome.ledgerEntry?.direction).toBe(LedgerDirection.Credit);
    expect(wallet.balance.amount).toBe('100.00');
    expect(refund.referenceTransactionId).toBe(bet.id);
  });

  test('apenas uma vez', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '40.00');
    const refund = wager(wallet, Kind.Refund, '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(run(wallet, refund, bet, true)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceAlreadyReversed });
    expect(wallet.balance.amount).toBe('60.00');
  });

  test('somente de uma BET', () => {
    const wallet = openWallet('100.00');
    const win = wager(wallet, Kind.Win, '10.00');
    run(wallet, win);
    const refund = wager(wallet, Kind.Refund, '10.00', { referenceExternalTransactionId: win.externalTransactionId });
    expect(run(wallet, refund, win)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceKindNotAllowed });
  });

  test('o valor deve ser igual ao da referência (sem reversão parcial)', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '40.00');
    const refund = wager(wallet, Kind.Refund, '39.99', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(run(wallet, refund, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceAmountMismatch });
  });

  test('a referência deve ser da mesma rodada / player / wallet / provedor', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '40.00');
    const refund = wager(wallet, Kind.Refund, '40.00', {
      referenceExternalTransactionId: bet.externalTransactionId,
      roundId: 'another-round',
    });
    expect(run(wallet, refund, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceMismatch });
  });

  test('de uma BET rejeitada é rejeitado', () => {
    const wallet = openWallet('10.00');
    const bet = wager(wallet, Kind.Bet, '40.00');
    run(wallet, bet);
    const refund = wager(wallet, Kind.Refund, '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(run(wallet, refund, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceNotProcessed });
  });

  test('exige referência', () => {
    const wallet = openWallet();
    expect(() => wager(wallet, Kind.Refund, '1.00')).toThrow(InvalidWagerTransactionError);
    expect(() => wager(wallet, Kind.Rollback, '1.00')).toThrow(InvalidWagerTransactionError);
  });
});

describe('ROLLBACK', () => {
  test('de uma BET credita', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '30.00');
    const rollback = wager(wallet, Kind.Rollback, '30.00', { referenceExternalTransactionId: bet.externalTransactionId });
    const outcome = run(wallet, rollback, bet);
    expect(outcome.type === 'PROCESSED' && outcome.ledgerEntry?.direction).toBe(LedgerDirection.Credit);
    expect(wallet.balance.amount).toBe('100.00');
  });

  test('de um WIN debita', () => {
    const wallet = openWallet('100.00');
    const win = wager(wallet, Kind.Win, '50.00');
    run(wallet, win);
    const rollback = wager(wallet, Kind.Rollback, '50.00', { referenceExternalTransactionId: win.externalTransactionId });
    const outcome = run(wallet, rollback, win);
    expect(outcome.type === 'PROCESSED' && outcome.ledgerEntry?.direction).toBe(LedgerDirection.Debit);
    expect(wallet.balance.amount).toBe('100.00');
  });

  test('de um REFUND debita', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '20.00');
    const refund = wager(wallet, Kind.Refund, '20.00', { referenceExternalTransactionId: bet.externalTransactionId });
    run(wallet, refund, bet);
    const rollback = wager(wallet, Kind.Rollback, '20.00', { referenceExternalTransactionId: refund.externalTransactionId });
    run(wallet, rollback, refund);
    expect(rollback.status).toBe(Status.Processed);
    expect(wallet.balance.amount).toBe('80.00');
  });

  test('que deixaria o saldo negativo é rejeitado com código diferente do de uma BET sem saldo', () => {
    const wallet = openWallet('0.00');
    const win = wager(wallet, Kind.Win, '50.00');
    run(wallet, win);
    processedBet(wallet, '45.00');
    const rollback = wager(wallet, Kind.Rollback, '50.00', { referenceExternalTransactionId: win.externalTransactionId });
    expect(run(wallet, rollback, win)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReversalInsufficientFunds });
    expect(FailureCode.ReversalInsufficientFunds).not.toBe(FailureCode.InsufficientFunds);
    expect(wallet.balance.amount).toBe('5.00');
  });

  test('de um ROLLBACK não é permitido', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '10.00');
    const rollback = wager(wallet, Kind.Rollback, '10.00', { referenceExternalTransactionId: bet.externalTransactionId });
    run(wallet, rollback, bet);
    const again = wager(wallet, Kind.Rollback, '10.00', { referenceExternalTransactionId: rollback.externalTransactionId });
    expect(run(wallet, again, rollback)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceKindNotAllowed });
  });
});

describe('referências fora de ordem', () => {
  test('referência ausente deixa a transação aguardando com backoff exponencial e rejeita ao esgotar', () => {
    const wallet = openWallet('100.00');
    const refund = wager(wallet, Kind.Refund, '10.00', { referenceExternalTransactionId: 'not-yet' });

    expect(run(wallet, refund)).toEqual({ type: 'PENDING_REFERENCE', firstTime: true });
    expect(refund.status).toBe(Status.PendingReference);
    expect(refund.nextAttemptAt?.getTime()).toBe(NOW.getTime() + 1000);

    expect(run(wallet, refund)).toEqual({ type: 'PENDING_REFERENCE', firstTime: false });
    expect(refund.nextAttemptAt?.getTime()).toBe(NOW.getTime() + 2000);
    run(wallet, refund);
    expect(refund.referenceAttempts).toBe(3);

    expect(run(wallet, refund)).toEqual({ type: 'REJECTED', failureCode: FailureCode.ReferenceNotFound });
    expect(wallet.balance.amount).toBe('100.00');
  });

  test('transação pendente é aplicada quando a referência chega', () => {
    const wallet = openWallet('100.00');
    const bet = wager(wallet, Kind.Bet, '10.00');
    const rollback = wager(wallet, Kind.Rollback, '10.00', { referenceExternalTransactionId: bet.externalTransactionId });
    run(wallet, rollback);
    expect(rollback.status).toBe(Status.PendingReference);
    run(wallet, bet);
    run(wallet, rollback, bet);
    expect(rollback.status).toBe(Status.Processed);
    expect(wallet.balance.amount).toBe('100.00');
  });
});

describe('moeda e titularidade', () => {
  test('conflito de moeda é rejeição de negócio, não exceção', () => {
    const wallet = openWallet('100.00', 'BRL');
    const bet = WagerTransaction.create({
      ...wager(wallet, Kind.Bet, '1.00'),
      money: Money.from({ amount: '1.00', currency: 'USD' }),
    });
    expect(run(wallet, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.CurrencyMismatch });
    expect(wallet.balance.amount).toBe('100.00');
  });

  test('o playerId deve ser dono da wallet', () => {
    const wallet = openWallet('100.00');
    const bet = wager(wallet, Kind.Bet, '1.00', { playerId: 'someone-else' });
    expect(run(wallet, bet)).toEqual({ type: 'REJECTED', failureCode: FailureCode.WalletPlayerMismatch });
  });
});

describe('máquina de estados da WagerTransaction', () => {
  test('OPENING não pode ser enviado', () => {
    const wallet = openWallet();
    expect(() => wager(wallet, Kind.Opening, '1.00')).toThrow(InvalidWagerTransactionError);
  });

  test('estados terminais não transicionam', () => {
    const wallet = openWallet('100.00');
    const bet = processedBet(wallet, '1.00');
    expect(() => bet.reject(FailureCode.InsufficientFunds, brl('0.00'), NOW)).toThrow(InvalidTransactionStateError);
    expect(() => bet.markProcessed(undefined, brl('0.00'), NOW)).toThrow(InvalidTransactionStateError);
    expect(() => bet.markPendingReference(brl('0.00'), NOW, POLICY)).toThrow(InvalidTransactionStateError);
    expect(() => bet.fail(FailureCode.ProcessingFailed, brl('0.00'), NOW)).toThrow(InvalidTransactionStateError);
  });

  test('mesma idempotency key com hash de payload diferente não confere', () => {
    const wallet = openWallet();
    const bet = wager(wallet, Kind.Bet, '1.00', { payloadHash: 'a'.repeat(64) });
    expect(bet.matchesPayload('a'.repeat(64))).toBe(true);
    expect(bet.matchesPayload('b'.repeat(64))).toBe(false);
  });

  test('valores positivos: zero só é válido para LOSS', () => {
    const wallet = openWallet();
    expect(() => wager(wallet, Kind.Bet, '0.00')).toThrow(InvalidWagerTransactionError);
    expect(() => wager(wallet, Kind.Loss, '0.00')).not.toThrow();
  });
});
