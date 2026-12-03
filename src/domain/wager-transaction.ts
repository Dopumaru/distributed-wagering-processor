import { InvalidTransactionStateError, InvalidWagerTransactionError } from './errors';
import { FailureCode } from './failure-code';
import type { Money } from './money';
import { LedgerDirection } from './wallet-ledger-entry';

export enum WagerTransactionKind {
  Opening = 'OPENING', // interno: crédito de abertura da wallet
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export enum WagerTransactionStatus {
  Pending = 'PENDING', // só existe em memória, antes da primeira decisão
  PendingReference = 'PENDING_REFERENCE',
  Processed = 'PROCESSED',
  Rejected = 'REJECTED',
  Failed = 'FAILED',
}

export const SUBMITTABLE_KINDS = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
] as const;

const TERMINAL = [WagerTransactionStatus.Processed, WagerTransactionStatus.Rejected, WagerTransactionStatus.Failed];
const REVERSALS = [WagerTransactionKind.Refund, WagerTransactionKind.Rollback];

/** Quais tipos cada tipo pode referenciar. Tipos ausentes aqui não podem ter referência. */
const ALLOWED_REFERENCES: Partial<Record<WagerTransactionKind, WagerTransactionKind[]>> = {
  [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Rollback]: [WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Refund],
};

export interface ReferenceRetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export type ReferenceCheck =
  | { status: 'ready' }
  | { status: 'wait' }
  | { status: 'invalid'; failureCode: FailureCode };

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  correlationId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId: string | undefined;
  createdAt: Date;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  status: WagerTransactionStatus;
  referenceTransactionId: string | undefined;
  failureCode: FailureCode | undefined;
  /** Saldo observado no momento da decisão; é o que um replay idempotente devolve. */
  resultBalance: Money | undefined;
  referenceAttempts: number;
  nextAttemptAt: Date | undefined;
  processedAt: Date | undefined;
}

/**
 * Transições válidas:
 *   PENDING           -> PROCESSED | REJECTED | FAILED | PENDING_REFERENCE
 *   PENDING_REFERENCE -> PENDING_REFERENCE (nova tentativa) | PROCESSED | REJECTED | FAILED
 *   PROCESSED, REJECTED e FAILED são terminais: qualquer transição lança InvalidTransactionStateError.
 */
export class WagerTransaction {
  readonly id: string;
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly correlationId: string;
  readonly walletId: string;
  readonly playerId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: WagerTransactionKind;
  readonly money: Money;
  readonly referenceExternalTransactionId: string | undefined;
  readonly createdAt: Date;
  private state: Pick<
    WagerTransactionState,
    'status' | 'referenceTransactionId' | 'failureCode' | 'resultBalance' | 'referenceAttempts' | 'nextAttemptAt' | 'processedAt'
  >;

  private constructor(s: WagerTransactionState) {
    this.id = s.id;
    this.providerId = s.providerId;
    this.externalTransactionId = s.externalTransactionId;
    this.idempotencyKey = s.idempotencyKey;
    this.payloadHash = s.payloadHash;
    this.correlationId = s.correlationId;
    this.walletId = s.walletId;
    this.playerId = s.playerId;
    this.roundId = s.roundId;
    this.gameId = s.gameId;
    this.kind = s.kind;
    this.money = s.money;
    this.referenceExternalTransactionId = s.referenceExternalTransactionId;
    this.createdAt = s.createdAt;
    this.state = {
      status: s.status,
      referenceTransactionId: s.referenceTransactionId,
      failureCode: s.failureCode,
      resultBalance: s.resultBalance,
      referenceAttempts: s.referenceAttempts,
      nextAttemptAt: s.nextAttemptAt,
      processedAt: s.processedAt,
    };
  }

  static create(props: CreateWagerTransactionProps): WagerTransaction {
    const { kind, money, externalTransactionId } = props;
    const reference = props.referenceExternalTransactionId;
    if (!(SUBMITTABLE_KINDS as readonly WagerTransactionKind[]).includes(kind)) {
      throw new InvalidWagerTransactionError(`o tipo ${kind} não pode ser enviado`);
    }
    if (REVERSALS.includes(kind) && !reference) {
      throw new InvalidWagerTransactionError(`${kind} exige referenceExternalTransactionId`);
    }
    if (reference !== undefined && !ALLOWED_REFERENCES[kind]) {
      throw new InvalidWagerTransactionError(`${kind} não pode referenciar outra transação`);
    }
    if (reference === externalTransactionId) {
      throw new InvalidWagerTransactionError('uma transação não pode referenciar a si mesma');
    }
    if (kind !== WagerTransactionKind.Loss && !money.isPositive()) {
      throw new InvalidWagerTransactionError(`o valor de ${kind} deve ser maior que zero`);
    }
    return WagerTransaction.pending(props);
  }

  static opening(props: {
    id: string;
    walletId: string;
    playerId: string;
    money: Money;
    payloadHash: string;
    correlationId: string;
    createdAt: Date;
  }): WagerTransaction {
    const externalId = `opening:${props.walletId}`;
    return WagerTransaction.pending({
      ...props,
      providerId: 'internal',
      externalTransactionId: externalId,
      idempotencyKey: externalId,
      roundId: 'opening',
      gameId: 'opening',
      kind: WagerTransactionKind.Opening,
      referenceExternalTransactionId: undefined,
    });
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(state);
  }

  private static pending(props: CreateWagerTransactionProps): WagerTransaction {
    return new WagerTransaction({
      ...props,
      status: WagerTransactionStatus.Pending,
      referenceTransactionId: undefined,
      failureCode: undefined,
      resultBalance: undefined,
      referenceAttempts: 0,
      nextAttemptAt: undefined,
      processedAt: undefined,
    });
  }

  get status(): WagerTransactionStatus {
    return this.state.status;
  }
  get referenceTransactionId(): string | undefined {
    return this.state.referenceTransactionId;
  }
  get failureCode(): FailureCode | undefined {
    return this.state.failureCode;
  }
  get resultBalance(): Money | undefined {
    return this.state.resultBalance;
  }
  get referenceAttempts(): number {
    return this.state.referenceAttempts;
  }
  get nextAttemptAt(): Date | undefined {
    return this.state.nextAttemptAt;
  }
  get processedAt(): Date | undefined {
    return this.state.processedAt;
  }

  markProcessed(referenceTransactionId: string | undefined, balance: Money, at: Date): void {
    this.finish(WagerTransactionStatus.Processed, balance, at);
    this.state.referenceTransactionId = referenceTransactionId;
  }

  reject(code: FailureCode, balance: Money, at: Date): void {
    this.finish(WagerTransactionStatus.Rejected, balance, at);
    this.state.failureCode = code;
  }

  fail(code: FailureCode, balance: Money, at: Date): void {
    this.finish(WagerTransactionStatus.Failed, balance, at);
    this.state.failureCode = code;
  }

  /** Cada chamada conta uma tentativa e agenda a próxima com backoff exponencial. */
  markPendingReference(balance: Money, at: Date, policy: ReferenceRetryPolicy): void {
    this.assertNotTerminal();
    const attempts = this.state.referenceAttempts + 1;
    const delay = Math.min(policy.baseDelayMs * 2 ** (attempts - 1), policy.maxDelayMs);
    this.state.status = WagerTransactionStatus.PendingReference;
    this.state.resultBalance = balance;
    this.state.referenceAttempts = attempts;
    this.state.nextAttemptAt = new Date(at.getTime() + delay);
  }

  isTerminal(): boolean {
    return TERMINAL.includes(this.state.status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  /** REFUND e ROLLBACK: exigem referência e só podem reverter uma vez. */
  isReversal(): boolean {
    return REVERSALS.includes(this.kind);
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  hasExhaustedReferenceRetries(policy: ReferenceRetryPolicy): boolean {
    return this.state.referenceAttempts >= policy.maxAttempts;
  }

  /** ROLLBACK movimenta o dinheiro na direção oposta à da transação que reverte. */
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback:
        if (!reference) {
          throw new InvalidTransactionStateError('a direção do ROLLBACK exige a transação referenciada');
        }
        return reference.ledgerDirectionFor() === LedgerDirection.Debit ? LedgerDirection.Credit : LedgerDirection.Debit;
      case WagerTransactionKind.Loss:
        throw new InvalidTransactionStateError('LOSS não movimenta o saldo');
    }
  }

  checkReference(reference: WagerTransaction | null): ReferenceCheck {
    if (!reference) return { status: 'wait' };

    const allowed = ALLOWED_REFERENCES[this.kind] ?? [];
    if (!allowed.includes(reference.kind)) {
      return { status: 'invalid', failureCode: FailureCode.ReferenceKindNotAllowed };
    }
    const sameContext =
      reference.providerId === this.providerId &&
      reference.playerId === this.playerId &&
      reference.walletId === this.walletId &&
      reference.money.currency === this.money.currency &&
      reference.roundId === this.roundId;
    if (!sameContext) {
      return { status: 'invalid', failureCode: FailureCode.ReferenceMismatch };
    }
    if (this.isReversal() && !reference.money.equals(this.money)) {
      return { status: 'invalid', failureCode: FailureCode.ReferenceAmountMismatch };
    }
    if (reference.status === WagerTransactionStatus.Rejected || reference.status === WagerTransactionStatus.Failed) {
      return { status: 'invalid', failureCode: FailureCode.ReferenceNotProcessed };
    }
    if (reference.status !== WagerTransactionStatus.Processed) {
      return { status: 'wait' };
    }
    return { status: 'ready' };
  }

  private finish(status: WagerTransactionStatus, balance: Money, at: Date): void {
    this.assertNotTerminal();
    this.state.status = status;
    this.state.resultBalance = balance;
    this.state.processedAt = at;
    this.state.nextAttemptAt = undefined;
  }

  private assertNotTerminal(): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(`a transação ${this.id} já está no status terminal ${this.status}`);
    }
  }
}
