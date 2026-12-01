import { ConcurrencyConflictError } from './errors';

/**
 * Reexecuta a unidade de trabalho inteira quando ela perde uma corrida (timeout de lock, deadlock, chave única).
 * Cada tentativa abre uma transação nova e relê o estado, então uma retentativa pode virar replay idempotente.
 */
export async function retryOnConflict<T>(
  work: () => Promise<T>,
  onRetry: () => void,
  maxAttempts = 3,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof ConcurrencyConflictError) || attempt >= maxAttempts) {
        throw error;
      }
      onRetry();
      await Bun.sleep(10 * attempt + Math.random() * 20);
    }
  }
}
