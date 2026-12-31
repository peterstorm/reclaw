import { describe, expect, it } from 'vitest';
import { type Decision, type Fugue, fugueAccessSchema } from '../core/fugue-review.js';
import { createFugueClient } from './fugue-client.js';

const TOKEN = 'fgt_invented-token';
const ACCESS = fugueAccessSchema.parse({ url: 'https://fugue.example', token: TOKEN });
const GATE = { runId: 'run/1', nodeId: 'review', opening: 'opening-1' };

/** A client whose every request is recorded and answered with `status` and `body`. */
const clientAnswered = (status: number, body: unknown) => {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const fugue = createFugueClient(ACCESS, async (url, init) => {
    requests.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  });
  return { fugue, requests };
};
const APPROVE: Decision = { kind: 'approve' };
const data = (value: unknown) => ({ ok: true, data: value });

const calls: readonly [string, (fugue: Fugue) => Promise<unknown>][] = [
  ['openReviews', (fugue) => fugue.openReviews()],
  ['review', (fugue) => fugue.review('run-1')],
  ['run', (fugue) => fugue.run('run-1')],
  ['decide', (fugue) => fugue.decide(GATE, APPROVE)],
];

describe('createFugueClient', () => {
  it('lists what is open, with its token, and follows no redirect with it', async () => {
    const open = { runId: 'run-1', opening: 'opening-1', openUntil: 9 };
    const { fugue, requests } = clientAnswered(200, data({ reviews: [{ ...open, dagId: 'd' }] }));
    expect(await fugue.openReviews()).toEqual({ ok: true, value: [open] });
    expect(requests).toMatchObject([
      {
        url: 'https://fugue.example/reviews',
        init: {
          method: 'GET',
          signal: expect.any(AbortSignal),
          redirect: 'manual',
          headers: { Authorization: `Bearer ${TOKEN}` },
        },
      },
    ]);
  });

  it('sends a decision about exactly the review that was read, and a reason with a rejection', async () => {
    const { fugue, requests } = clientAnswered(
      200,
      data({ status: 'resuming', outcome: 'accepted' }),
    );
    expect(await fugue.decide(GATE, APPROVE)).toEqual({ ok: true, value: 'taken' });
    for (const reason of ['The title is wrong', null]) {
      expect(await fugue.decide(GATE, { kind: 'reject', reason })).toEqual({
        ok: true,
        value: 'taken',
      });
    }
    expect(requests.map(({ url }) => url)).toEqual(
      Array(3).fill('https://fugue.example/runs/run%2F1/approve'),
    );
    const gate = { nodeId: 'review', opening: 'opening-1' };
    expect(requests.map(({ init }) => JSON.parse(String(init?.body)))).toEqual([
      { decision: 'approve', ...gate },
      { decision: 'reject', reason: 'The title is wrong', ...gate },
      { decision: 'reject', reason: 'no reason given', ...gate },
    ]);
  });

  it('reads a review, a run, and that there is none', async () => {
    const review = { ...GATE, dagId: 'd', prompt: 'ok?', actsAs: 'nobody', output: { a: 1 } };
    expect(await clientAnswered(200, data(review)).fugue.review('r')).toEqual({
      ok: true,
      value: review,
    });
    expect(await clientAnswered(200, data({ status: 'completed' })).fugue.run('r')).toEqual({
      ok: true,
      value: { kind: 'completed' },
    });
    const answered = (status: number, error: string) => clientAnswered(status, { error }).fugue;
    const over = [answered(409, 'run-not-suspended'), answered(404, 'run-not-found')];
    for (const fugue of over) {
      expect(await fugue.review('r')).toEqual({ ok: true, value: null });
      expect(await fugue.decide(GATE, APPROVE)).toEqual({ ok: true, value: 'over' });
    }
    expect(await answered(404, 'run-not-found').run('r')).toEqual({
      ok: true,
      value: { kind: 'unknown' },
    });
  });

  it('a decision that Fugue already had from us is taken', async () => {
    const { fugue } = clientAnswered(200, data({ outcome: 'duplicate' }));
    expect(await fugue.decide(GATE, APPROVE)).toEqual({ ok: true, value: 'taken' });
  });

  it.each(calls)(
    '%s: a refusal, a redirect and an answer that is not Fugue’s are failures',
    async (_name, call) => {
      const refused = (status: number, detail: string) => ({
        ok: false,
        error: { kind: 'refused', status, detail },
      });
      expect(await call(clientAnswered(401, { error: 'unauthorized' }).fugue)).toEqual(
        refused(401, 'unauthorized'),
      );
      expect(await call(clientAnswered(404, 'no such page').fugue)).toEqual(
        refused(404, 'not an answer of Fugue'),
      );
      expect(await call(clientAnswered(302, '').fugue)).toEqual(
        refused(302, 'not an answer of Fugue'),
      );
      expect(await call(clientAnswered(500, '<html>').fugue)).toEqual(
        refused(500, 'not an answer of Fugue'),
      );
    },
  );

  it.each(calls)(
    '%s: a successful answer of another shape is a failure that names where, not what',
    async (_name, call) => {
      const wrong = { reviews: [{ runId: 7 }], status: 8, outcome: 'private' };
      const answer = await call(clientAnswered(200, data(wrong)).fugue);
      expect(answer).toMatchObject({ ok: false, error: { kind: 'refused', status: 200 } });
      expect(JSON.stringify(answer)).toMatch(/an answer that reclaw cannot read \(data\.[^)]+\)/);
      expect(JSON.stringify(answer)).not.toContain('private');
    },
  );

  it.each(calls)('%s: a request that fails says so, without the token', async (_name, call) => {
    const fugue = createFugueClient(ACCESS, () =>
      Promise.reject(new TypeError(`cannot send ${TOKEN}`)),
    );
    expect(await call(fugue)).toEqual({
      ok: false,
      error: { kind: 'unreachable', detail: 'TypeError' },
    });
  });

  it('names the code of a network failure, on the error or its cause', async () => {
    const failing = (thrown: unknown) => createFugueClient(ACCESS, () => Promise.reject(thrown));
    const refusedConnection = Object.assign(new Error('x'), { code: 'ConnectionRefused' });
    const wrapped = new TypeError('x', {
      cause: Object.assign(new Error('y'), { code: 'ENOTFOUND' }),
    });
    const details = await Promise.all(
      [refusedConnection, wrapped, 'odd'].map(async (thrown) => {
        const answer = await failing(thrown).openReviews();
        return answer.ok ? 'ok' : answer.error.detail;
      }),
    );
    expect(details).toEqual(['Error ConnectionRefused', 'TypeError ENOTFOUND', 'network error']);
  });
});
