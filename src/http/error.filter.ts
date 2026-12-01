import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import {
  ConcurrencyConflictError,
  IdempotencyConflictError,
  InfrastructureUnavailableError,
  NotFoundError,
  ValidationError,
  WalletAlreadyExistsError,
} from '../application/errors';
import { InvalidMoneyError, InvalidWagerTransactionError } from '../domain/errors';
import { errorFields, logger } from '../observability/logger';

interface ErrorBody {
  error: string;
  message: string;
  issues?: unknown[];
}

/**
 * Um único mapeamento para todos os endpoints, para o provedor decidir só pelo status:
 *   400 INVALID_PAYLOAD          corrigir a requisição, nunca reenviar igual
 *   404 NOT_FOUND                wallet / transação inexistente
 *   409 IDEMPOTENCY_CONFLICT     key reutilizada com outro payload; WALLET_ALREADY_EXISTS
 *   422 (só no submit)           rejeição de negócio, o corpo traz status + failureCode (ver controller)
 *   202 (só no submit)           aceita, aguardando a transação referenciada
 *   503 TEMPORARILY_UNAVAILABLE  transitório (banco/lock/broker); reenviar a mesma requisição, que é idempotente
 *   500 INTERNAL_ERROR           bug
 */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const [status, body] = this.map(exception);
    if (status === HttpStatus.SERVICE_UNAVAILABLE) response.setHeader('Retry-After', '1');
    if (status >= 500) logger.error(errorFields(exception), 'falha na requisição');
    response.status(status).json(body);
  }

  private map(e: unknown): [number, ErrorBody] {
    if (e instanceof ValidationError) {
      return [400, { error: 'INVALID_PAYLOAD', message: e.message, issues: e.issues }];
    }
    if (e instanceof InvalidMoneyError || e instanceof InvalidWagerTransactionError) {
      return [400, { error: 'INVALID_PAYLOAD', message: e.message }];
    }
    if (e instanceof NotFoundError) return [404, { error: 'NOT_FOUND', message: e.message }];
    if (e instanceof IdempotencyConflictError) return [409, { error: 'IDEMPOTENCY_CONFLICT', message: e.message }];
    if (e instanceof WalletAlreadyExistsError) return [409, { error: 'WALLET_ALREADY_EXISTS', message: e.message }];
    if (e instanceof ConcurrencyConflictError || e instanceof InfrastructureUnavailableError) {
      return [503, { error: 'TEMPORARILY_UNAVAILABLE', message: 'falha temporária, reenvie a mesma requisição' }];
    }
    if (e instanceof HttpException) {
      const status = e.getStatus();
      return [status, { error: status === 400 ? 'INVALID_PAYLOAD' : 'HTTP_ERROR', message: e.message }];
    }
    return [500, { error: 'INTERNAL_ERROR', message: 'erro inesperado' }];
  }
}
