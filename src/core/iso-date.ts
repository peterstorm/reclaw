// A calendar day as text. Parsed once at the edge, so nothing past it meets a day that does not exist.

import { z } from 'zod';

export type IsoDate = string & { readonly __brand: 'IsoDate' };

export const isoDateSchema = z.string().transform((raw, ctx): IsoDate => {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? Date.parse(`${raw}T00:00:00Z`) : Number.NaN;
  // The round trip rejects dates such as 2026-02-31, which Date.parse rolls over.
  if (!Number.isNaN(time) && new Date(time).toISOString().startsWith(raw)) return raw as IsoDate;
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'expected a YYYY-MM-DD date' });
  return z.NEVER;
});
