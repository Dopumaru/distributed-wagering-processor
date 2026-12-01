import { newId } from '../../src/domain/ids';
import { Money } from '../../src/domain/money';
import { Wallet } from '../../src/domain/wallet';
import {
  type ReferenceRetryPolicy,
  WagerTransaction,
  WagerTransactionKind,
} from '../../src/domain/wager-transaction';

export const NOW = new Date('2026-07-29T15:00:00.000Z');
export const POLICY: ReferenceRetryPolicy = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 };

export const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

export function openWallet(balance = '100.00', currency = 'BRL'): Wallet {
  return Wallet.open({
    id: newId(),
    playerId: newId(),
    initialBalance: Money.from({ amount: balance, currency }),
    openingTransactionId: newId(),
    now: NOW,
  }).wallet;
}

export function wager(
  wallet: Wallet,
  kind: WagerTransactionKind,
  amount: string,
  overrides: Partial<Parameters<typeof WagerTransaction.create>[0]> = {},
): WagerTransaction {
  const externalTransactionId = overrides.externalTransactionId ?? `tx-${newId()}`;
  return WagerTransaction.create({
    id: newId(),
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    payloadHash: 'a'.repeat(64),
    correlationId: newId(),
    walletId: wallet.id,
    playerId: wallet.playerId,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind,
    money: Money.from({ amount, currency: wallet.currency }),
    referenceExternalTransactionId: undefined,
    createdAt: NOW,
    ...overrides,
  });
}
