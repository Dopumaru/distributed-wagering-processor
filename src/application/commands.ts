import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SUBMITTABLE_KINDS } from '../domain/wager-transaction';
import { ValidationError } from './errors';

const id = z.string().trim().min(1).max(200);
const moneySchema = z.object({ amount: z.string(), currency: z.string() }).strict();

export const wagerPayloadSchema = z
  .object({
    providerId: id,
    externalTransactionId: id,
    playerId: z.string().uuid(),
    walletId: z.string().uuid(),
    roundId: id,
    gameId: id,
    kind: z.enum(SUBMITTABLE_KINDS),
    money: moneySchema,
    referenceExternalTransactionId: id.optional(),
  })
  .strict();

export type WagerPayload = z.infer<typeof wagerPayloadSchema>;

export interface SubmitWagerCommand extends WagerPayload {
  idempotencyKey: string;
}

export const idempotencyKeySchema = z.string().trim().min(1).max(255);

export const createWalletSchema = z
  .object({ playerId: z.string().uuid(), initialBalance: moneySchema })
  .strict();

export type CreateWalletCommand = z.infer<typeof createWalletSchema>;

export function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationError('payload inválido', result.error.issues);
  }
  return result.data;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * payloadHash = SHA-256 (hex) do JSON canônico apenas dos campos de negócio.
 * O header Idempotency-Key e os metadados de transporte (messageId, occurredAt) ficam de fora.
 * O money entra normalizado, então "25.5" e "25.50" são o mesmo payload.
 */
export function payloadHash(payload: WagerPayload, normalizedMoney: { amount: string; currency: string }): string {
  return sha256(canonicalJson({ ...payload, money: normalizedMoney }));
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
