import type { z } from 'zod';
import { type Result, err, ok } from './types.js';

export type ModelJsonError = { readonly kind: 'not-json' } | { readonly kind: 'wrong-shape' };

/**
 * The one JSON object in a model's reply, parsed with `schema`. Models wrap JSON in a code fence
 * or a sentence, so everything outside the outermost braces is ignored. The error never quotes
 * the reply.
 */
export function parseModelJson<T>(
  reply: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): Result<T, ModelJsonError> {
  let raw: unknown;
  try {
    raw = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1));
  } catch {
    return err({ kind: 'not-json' });
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? ok(parsed.data) : err({ kind: 'wrong-shape' });
}
