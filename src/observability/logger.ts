import { AsyncLocalStorage } from 'node:async_hooks';
import type { LoggerService } from '@nestjs/common';
import pino from 'pino';

/** Identificadores permitidos nos logs. Valores monetários e payloads completos nunca são registrados, de propósito. */
export interface LogContext {
  correlationId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
}

const context = new AsyncLocalStorage<LogContext>();

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'wagering', pid: process.pid },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ level: label }) },
  mixin: () => ({ ...context.getStore() }),
});

export function withLogContext<T>(fields: LogContext, fn: () => T): T {
  return context.run({ ...context.getStore(), ...fields }, fn);
}

export function addLogContext(fields: LogContext): void {
  const store = context.getStore();
  if (store) Object.assign(store, fields);
}

export function errorFields(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { error: { type: error.name, message: error.message, code: (error as { code?: unknown }).code } };
  }
  return { error: { message: String(error) } };
}

export class NestPinoLogger implements LoggerService {
  log(message: unknown, nestContext?: string) {
    logger.info({ nestContext }, String(message));
  }
  error(message: unknown, trace?: string, nestContext?: string) {
    logger.error({ nestContext, trace }, String(message));
  }
  warn(message: unknown, nestContext?: string) {
    logger.warn({ nestContext }, String(message));
  }
  debug(message: unknown, nestContext?: string) {
    logger.debug({ nestContext }, String(message));
  }
  verbose(message: unknown, nestContext?: string) {
    logger.trace({ nestContext }, String(message));
  }
}
