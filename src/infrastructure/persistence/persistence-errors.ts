import {
  ConnectionException,
  DeadlockException,
  LockWaitTimeoutException,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import {
  ApplicationError,
  ConcurrencyConflictError,
  InfrastructureUnavailableError,
  UniqueConstraintError,
} from '../../application/errors';
import { DomainError } from '../../domain/errors';

const RETRYABLE_SQLSTATES = new Set(['40001', '40P01', '55P03']); // falha de serialização, deadlock, lock_not_available
const UNAVAILABLE_SQLSTATES = new Set(['08000', '08001', '08003', '08004', '08006', '53300', '57P01', '57P02', '57P03']);
const UNAVAILABLE_ERRNO = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);

export function translatePersistenceError(error: unknown): unknown {
  if (error instanceof ApplicationError || error instanceof DomainError || !(error instanceof Error)) {
    return error;
  }
  const code = String((error as { code?: unknown }).code ?? '');
  if (error instanceof UniqueConstraintViolationException || code === '23505') {
    return new UniqueConstraintError(constraintOf(error), error);
  }
  if (error instanceof DeadlockException || error instanceof LockWaitTimeoutException || RETRYABLE_SQLSTATES.has(code)) {
    return new ConcurrencyConflictError(error.message, error);
  }
  if (
    error instanceof ConnectionException ||
    UNAVAILABLE_SQLSTATES.has(code) ||
    UNAVAILABLE_ERRNO.has(code) ||
    /Timeout acquiring a connection|Connection terminated|connect ECONNREFUSED/i.test(error.message)
  ) {
    return new InfrastructureUnavailableError('banco de dados indisponível', error);
  }
  return error;
}

function constraintOf(error: Error): string | undefined {
  const explicit = (error as { constraint?: unknown }).constraint;
  if (typeof explicit === 'string') return explicit;
  return /constraint "([^"]+)"/.exec(error.message)?.[1];
}
