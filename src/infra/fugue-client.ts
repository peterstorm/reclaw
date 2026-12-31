// ─── Fugue (HTTP adapter) ─────────────────────────────────────────────────────
//
// The only code that talks to Fugue. It reads reviews and the state of a run, and
// sends decisions; no other call exists. A failure never carries the token or an output.

import { match } from 'ts-pattern';
import { z } from 'zod';
import {
  type Decision,
  type Fugue,
  type FugueAccess,
  type FugueFailure,
  openReviewSchema,
  reviewSchema,
  runStateSchema,
} from '../core/fugue-review.js';
import { isRecord } from '../core/is-record.js';
import { type Result, err, ok } from '../core/types.js';
import { type HttpFetch, readJson } from './http-fetch.js';

const REQUEST_TIMEOUT_MS = 10_000;

type Reply = { readonly status: number; readonly body: unknown };

const refusalSchema = z.object({ error: z.string() });

/** Fugue's name for why it refused; undefined when the answer is not Fugue's, such as a proxy's. */
const refusalOf = ({ body }: Reply): string | undefined =>
  refusalSchema.safeParse(body).data?.error;

const refused = (reply: Reply): Result<never, FugueFailure> =>
  err({
    kind: 'refused',
    status: reply.status,
    detail: refusalOf(reply) ?? 'not an answer of Fugue',
  });

/** The run waits at no review now, or at another one than was named. */
const isOver = (reply: Reply): boolean =>
  ['run-not-found', 'run-not-suspended'].includes(refusalOf(reply) ?? '');

/** The `data` of a successful answer. */
function dataOf<S extends z.ZodTypeAny>(
  schema: S,
  reply: Reply,
): Result<z.output<S>, FugueFailure> {
  if (reply.status !== 200) return refused(reply);
  const parsed = z.object({ data: schema }).safeParse(reply.body);
  if (parsed.success) return ok(parsed.data.data);
  const where = parsed.error.issues.map(({ path, code }) => `${path.join('.')}: ${code}`);
  return err({
    kind: 'refused',
    status: reply.status,
    detail: `an answer that reclaw cannot read (${where.slice(0, 3).join(', ')})`,
  });
}

/** The kind of a network failure and its code, such as `ECONNREFUSED`: its message could name more. */
function networkFailure(thrown: unknown): FugueFailure {
  const name = thrown instanceof Error ? thrown.name : 'network error';
  const codes = [thrown, isRecord(thrown) ? thrown.cause : undefined].flatMap((source) =>
    isRecord(source) && typeof source.code === 'string' ? [source.code] : [],
  );
  return { kind: 'unreachable', detail: [name, ...codes.slice(0, 1)].join(' ') };
}

const reviewsSchema = z.object({ reviews: z.array(openReviewSchema) });
/** `duplicate`: Fugue already had this decision from this token. */
const takenSchema = z.object({ outcome: z.enum(['accepted', 'duplicate']) });

/** Fugue wants a reason. Whoever started the run reads this one. */
const NO_REASON = 'no reason given';
const bodyOf = (decision: Decision) =>
  match(decision)
    .with({ kind: 'approve' }, ({ kind }) => ({ decision: kind }))
    .with({ kind: 'reject' }, ({ kind, reason }) => ({
      decision: kind,
      reason: reason ?? NO_REASON,
    }))
    .exhaustive();

const pathOf = (runId: string): string => `/runs/${encodeURIComponent(runId)}`;

export function createFugueClient({ url, token }: FugueAccess, fetchFn: HttpFetch = fetch): Fugue {
  const request = async (path: string, body?: object): Promise<Result<Reply, FugueFailure>> => {
    try {
      const response = await fetchFn(`${url}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // The token is for this address only.
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return ok({ status: response.status, body: await readJson(response) });
    } catch (thrown) {
      return err(networkFailure(thrown));
    }
  };

  return {
    openReviews: async () => {
      const reply = await request('/reviews');
      if (!reply.ok) return reply;
      const listed = dataOf(reviewsSchema, reply.value);
      return listed.ok ? ok(listed.value.reviews) : listed;
    },
    review: async (runId) => {
      const reply = await request(`${pathOf(runId)}/review`);
      if (!reply.ok) return reply;
      return isOver(reply.value) ? ok(null) : dataOf(reviewSchema, reply.value);
    },
    run: async (runId) => {
      const reply = await request(pathOf(runId));
      if (!reply.ok) return reply;
      return refusalOf(reply.value) === 'run-not-found'
        ? ok({ kind: 'unknown' })
        : dataOf(runStateSchema, reply.value);
    },
    decide: async ({ runId, nodeId, opening }, decision) => {
      const body = { ...bodyOf(decision), nodeId, opening };
      const reply = await request(`${pathOf(runId)}/approve`, body);
      if (!reply.ok) return reply;
      if (isOver(reply.value)) return ok('over');
      const taken = dataOf(takenSchema, reply.value);
      return taken.ok ? ok('taken') : taken;
    },
  };
}
