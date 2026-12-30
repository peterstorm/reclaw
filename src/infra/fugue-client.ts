// ─── Fugue (HTTP adapter) ─────────────────────────────────────────────────────
//
// The only code that talks to Fugue. It reads reviews and sends decisions; no other
// call exists. Failures carry a status and Fugue's error name, never the token or an output.

import { z } from 'zod';
import {
  type Decision,
  type Fugue,
  type FugueFailure,
  openReviewSchema,
  reviewSchema,
  runStateSchema,
} from '../core/fugue-review.js';
import { type Result, err, ok } from '../core/types.js';
import { type HttpFetch, readJson } from './http-fetch.js';

const REQUEST_TIMEOUT_MS = 10_000;

export type FugueAccess = { readonly url: string; readonly token: string };

type Reply = { readonly status: number; readonly body: unknown };

const refusalSchema = z.object({ error: z.string() });

const refused = ({ status, body }: Reply): Result<never, FugueFailure> =>
  err({
    kind: 'refused',
    status,
    detail: refusalSchema.safeParse(body).data?.error ?? 'not an answer of Fugue',
  });

/** The `data` of a successful answer. */
function dataOf<S extends z.ZodTypeAny>(
  schema: S,
  reply: Reply,
): Result<z.output<S>, FugueFailure> {
  const parsed = z.object({ data: schema }).safeParse(reply.body);
  return reply.status === 200 && parsed.success ? ok(parsed.data.data) : refused(reply);
}

const reviewsSchema = z.object({ reviews: z.array(openReviewSchema) });

const REJECT_REASON = 'Rejected in Telegram';
const bodyOf = (decision: Decision) =>
  decision === 'reject' ? { decision, reason: REJECT_REASON } : { decision };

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
      return err({
        kind: 'unreachable',
        detail: thrown instanceof Error ? thrown.name : 'network error',
      });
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
      const { status } = reply.value;
      return status === 409 || status === 404 ? ok(null) : dataOf(reviewSchema, reply.value);
    },
    run: async (runId) => {
      const reply = await request(pathOf(runId));
      if (!reply.ok) return reply;
      return reply.value.status === 404
        ? ok({ kind: 'unknown' })
        : dataOf(runStateSchema, reply.value);
    },
    decide: async ({ runId, nodeId, opening }, decision) => {
      const reply = await request(`${pathOf(runId)}/approve`, {
        ...bodyOf(decision),
        nodeId,
        opening,
      });
      if (!reply.ok) return reply;
      if (reply.value.status === 200) return ok('taken');
      return reply.value.status === 409 ? ok('over') : refused(reply.value);
    },
  };
}
