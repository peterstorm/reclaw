// ─── Instagram ingest report (pure) ───────────────────────────────────────────
//
// The weekly `ig-ingest-weekly` script skill runs `scripts/ig-ingest.ts` and turns its JSON into
// the one outcome the user sees: a short message when new posts were saved or something failed,
// silence when the run found nothing new (the usual week). All of the wording lives here so it is
// tested without a scraper, a transcriber or a network.

import { z } from 'zod';
import type { ScriptOutcome } from './script-skill.js';

const OutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('saved'), shortCode: z.string() }),
  z.object({ kind: z.literal('skipped-existing'), shortCode: z.string() }),
  z.object({
    kind: z.literal('failed'),
    shortCode: z.string().nullish(),
    stage: z.string().nullish(),
    reason: z.string().nullish(),
  }),
]);

const IngestJsonSchema = z.object({
  summary: z.object({
    saved: z.number().int().nonnegative(),
    skippedExisting: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  outcomes: z.array(OutcomeSchema).default([]),
});

/** How many failures the message spells out; the rest are counted. */
const MAX_FAILURES_LISTED = 3;

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * The outcome for one weekly run, from the JSON `ig-ingest.ts` printed. Unreadable output is a
 * message, never silence: a job that fails quietly is worse than none.
 */
export function reportIngest(handle: string, raw: unknown): ScriptOutcome {
  const parsed = IngestJsonSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      kind: 'message',
      text: `ig-ingest-weekly: @${handle} run produced output I could not read (${parsed.error.issues[0]?.message ?? 'invalid'}).`,
    };
  }
  const { summary, outcomes } = parsed.data;
  if (summary.failed === 0 && summary.saved === 0) return { kind: 'silent' };

  const lines: string[] = [];
  if (summary.saved > 0) {
    lines.push(
      `Instagram: ${summary.saved} new ${plural(summary.saved, 'post', 'posts')} from @${handle} saved (${summary.skippedExisting} already there). roadmap-relate folds them in tonight.`,
    );
  }
  if (summary.failed > 0) {
    const failures = outcomes.flatMap((o) => (o.kind === 'failed' ? [o] : []));
    const listed = failures
      .slice(0, MAX_FAILURES_LISTED)
      .map((f) => `${f.shortCode ?? '?'} (${f.stage ?? '?'}: ${f.reason ?? 'unknown'})`);
    const more = summary.failed - listed.length;
    lines.push(
      `ig-ingest-weekly: ${summary.failed} ${plural(summary.failed, 'post', 'posts')} from @${handle} failed${listed.length > 0 ? `: ${listed.join('; ')}` : ''}${more > 0 ? `; and ${more} more` : ''}. Re-running is safe.`,
    );
  }
  return { kind: 'message', text: lines.join('\n') };
}
