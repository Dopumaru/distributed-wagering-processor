export abstract class ApplicationError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = new.target.name;
  }
}

export class ValidationError extends ApplicationError {
  constructor(
    message: string,
    readonly issues: unknown[] = [],
  ) {
    super(message);
  }
}

export class IdempotencyConflictError extends ApplicationError {}

export class WalletAlreadyExistsError extends ApplicationError {}

export class NotFoundError extends ApplicationError {}

/** Corrida perdida para outra instância (timeout de lock, deadlock, chave única). Seguro tentar de novo. */
export class ConcurrencyConflictError extends ApplicationError {}

export class UniqueConstraintError extends ConcurrencyConflictError {
  constructor(
    readonly constraint: string | undefined,
    cause?: unknown,
  ) {
    super(`constraint única violada: ${constraint ?? 'desconhecida'}`, cause);
  }
}

export class InfrastructureUnavailableError extends ApplicationError {}
