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
  Pending = 'PENDING', // aceita, ainda não aplicada (só existe em memória, antes da primeira decisão)
  PendingReference = 'PENDING_REFERENCE', // aguardando a transação referenciada
  Processed = 'PROCESSED', // aplicada (terminal)
  Rejected = 'REJECTED', // violação de regra de negócio (terminal)
  Failed = 'FAILED', // erro permanente de infraestrutura (terminal, auditável)
}

export const SUBMITTABLE_KINDS = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
] as const;

const TERMINAL = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

/** Quais tipos cada tipo pode referenciar. Tipos ausentes aqui não podem ter referência. */
const ALLOWED_REFERENCES: Partial<Record<WagerTransactionKind, readonly WagerTransactionKind[]>> = {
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

export interface WagerTransactionState {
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
  status: WagerTransactionStatus;
  referenceTransactionId: string | undefined;
  failureCode: FailureCode | undefined;
  /** Saldo da wallet observado no momento da decisão; devolvido nos replays idempotentes. */
  resultBalance: Money | undefined;
  referenceAttempts: number;
  nextAttemptAt: Date | undefined;
  processedAt: Date | undefined;
}

export type CreateWagerTransactionProps = Pick<
  WagerTransactionState,
  | 'id'
  | 'providerId'
  | 'externalTransactionId'
  | 'idempotencyKey'
  | 'payloadHash'
  | 'correlationId'
  | 'walletId'
  | 'playerId'
  | 'roundId'
  | 'gameId'
  | 'kind'
  | 'money'
  | 'referenceExternalTransactionId'
  | 'createdAt'
>;

/**
 * Transições válidas:
 *   PENDING           -> PROCESSED | REJECTED | FAILED | PENDING_REFERENCE
 *   PENDING_REFERENCE -> PENDING_REFERENCE (nova tentativa) | PROCESSED | REJECTED | FAILED
 *   PROCESSED, REJECTED e FAILED são terminais: qualquer transição lança InvalidTransactionStateError.
 */
export class WagerTransaction {
  private constructor(
    readonly id: string,
    readonly providerId: string,
    readonly externalTransactionId: string,
    readonly idempotencyKey: string,
    readonly payloadHash: string,
    readonly correlationId: string,
    readonly walletId: string,
    readonly playerId: string,
    readonly roundId: string,
    readonly gameId: string,
    readonly kind: WagerTransactionKind,
    readonly money: Money,
    readonly referenceExternalTransactionId: string | undefined,
    readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId: string | undefined,
    private _failureCode: FailureCode | undefined,
    private _resultBalance: Money | undefined,
    private _referenceAttempts: number,
    private _nextAttemptAt: Date | undefined,
    private _processedAt: Date | undefined,
  ) {}

  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (!(SUBMITTABLE_KINDS as readonly WagerTransactionKind[]).includes(props.kind)) {
      throw new InvalidWagerTransactionError(`o tipo ${props.kind} não pode ser enviado`);
    }
    WagerTransaction.validateShape(props);
    return WagerTransaction.newPending(props);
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
    return WagerTransaction.newPending({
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

  static rehydrate(s: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      s.id, s.providerId, s.externalTransactionId, s.idempotencyKey, s.payloadHash, s.correlationId,
      s.walletId, s.playerId, s.roundId, s.gameId, s.kind, s.money, s.referenceExternalTransactionId,
      s.createdAt, s.status, s.referenceTransactionId, s.failureCode, s.resultBalance,
      s.referenceAttempts, s.nextAttemptAt, s.processedAt,
    );
  }

  private static newPending(p: CreateWagerTransactionProps): WagerTransaction {
    return new WagerTransaction(
      p.id, p.providerId, p.externalTransactionId, p.idempotencyKey, p.payloadHash, p.correlationId,
      p.walletId, p.playerId, p.roundId, p.gameId, p.kind, p.money, p.referenceExternalTransactionId,
      p.createdAt, WagerTransactionStatus.Pending, undefined, undefined, undefined, 0, undefined, undefined,
    );
  }

  private static validateShape(p: CreateWagerTransactionProps): void {
    const reference = p.referenceExternalTransactionId;
    const requiresReference = p.kind === WagerTransactionKind.Refund || p.kind === WagerTransactionKind.Rollback;
    if (requiresReference && !reference) {
      throw new InvalidWagerTransactionError(`${p.kind} exige referenceExternalTransactionId`);
    }
    if (reference !== undefined && !ALLOWED_REFERENCES[p.kind]) {
      throw new InvalidWagerTransactionError(`${p.kind} não pode referenciar outra transação`);
    }
    if (reference === p.externalTransactionId) {
      throw new InvalidWagerTransactionError('uma transação não pode referenciar a si mesma');
    }
    if (p.kind !== WagerTransactionKind.Loss && !p.money.isPositive()) {
      throw new InvalidWagerTransactionError(`o valor de ${p.kind} deve ser maior que zero`);
    }
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }
  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }
  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }
  get resultBalance(): Money | undefined {
    return this._resultBalance;
  }
  get referenceAttempts(): number {
    return this._referenceAttempts;
  }
  get nextAttemptAt(): Date | undefined {
    return this._nextAttemptAt;
  }
  get processedAt(): Date | undefined {
    return this._processedAt;
  }


  markProcessed(referenceTransactionId: string | undefined, balance: Money, at: Date): void {
    this.assertNotTerminal('processar');
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._resultBalance = balance;
    this._processedAt = at;
    this._nextAttemptAt = undefined;
  }

  markPendingReference(balance: Money, at: Date, policy: ReferenceRetryPolicy): void {
    this.assertNotTerminal('aguardar referência');
    this._status = WagerTransactionStatus.PendingReference;
    this._resultBalance = balance;
    this._referenceAttempts += 1;
    const delay = Math.min(policy.baseDelayMs * 2 ** (this._referenceAttempts - 1), policy.maxDelayMs);
    this._nextAttemptAt = new Date(at.getTime() + delay);
  }

  reject(code: FailureCode, balance: Money, at: Date): void {
    this.assertNotTerminal('rejeitar');
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._resultBalance = balance;
    this._processedAt = at;
    this._nextAttemptAt = undefined;
  }

  fail(code: FailureCode, balance: Money, at: Date): void {
    this.assertNotTerminal('falhar');
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._resultBalance = balance;
    this._processedAt = at;
    this._nextAttemptAt = undefined;
  }


  isTerminal(): boolean {
    return TERMINAL.has(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return this.isReversal();
  }

  isReversal(): boolean {
    return this.kind === WagerTransactionKind.Refund || this.kind === WagerTransactionKind.Rollback;
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  hasExhaustedReferenceRetries(policy: ReferenceRetryPolicy): boolean {
    return this._referenceAttempts >= policy.maxAttempts;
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
    if (!reference) {
      return { status: 'wait' };
    }
    const invalid = (failureCode: FailureCode): ReferenceCheck => ({ status: 'invalid', failureCode });
    if (!(ALLOWED_REFERENCES[this.kind] ?? []).includes(reference.kind)) {
      return invalid(FailureCode.ReferenceKindNotAllowed);
    }
    const sameContext =
      reference.providerId === this.providerId &&
      reference.playerId === this.playerId &&
      reference.walletId === this.walletId &&
      reference.money.currency === this.money.currency &&
      reference.roundId === this.roundId;
    if (!sameContext) {
      return invalid(FailureCode.ReferenceMismatch);
    }
    if (this.isReversal() && !reference.money.equals(this.money)) {
      return invalid(FailureCode.ReferenceAmountMismatch);
    }
    if (reference.status === WagerTransactionStatus.Rejected || reference.status === WagerTransactionStatus.Failed) {
      return invalid(FailureCode.ReferenceNotProcessed);
    }
    if (reference.status !== WagerTransactionStatus.Processed) {
      return { status: 'wait' };
    }
    return { status: 'ready' };
  }

  private assertNotTerminal(action: string): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(`não é possível ${action} a transação ${this.id}: o status ${this._status} é terminal`);
    }
  }
}
