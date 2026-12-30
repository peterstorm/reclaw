import { describe, expect, it } from 'vitest';
import type { Fugue } from '../core/fugue-review.js';
import { createFugueClient } from './fugue-client.js';

const TOKEN = 'fgt_invented-token';
const GATE = { runId: 'run/1', nodeId: 'review', opening: 'opening-1' };

/** A client whose every request is recorded and answered with `status` and `body`. */
const clientAnswered = (status: number, body: unknown) => {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const fugue = createFugueClient(
    { url: 'https://fugue.example', token: TOKEN },
    async (url, init) => {
      requests.push({ url, init });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    },
  );
  return { fugue, requests };
};
const data = (value: unknown) => ({ ok: true, data: value });

const calls: readonly [string, (fugue: Fugue) => Promise<unknown>][] = [
  ['openReviews', (fugue) => fugue.openReviews()],
  ['review', (fugue) => fugue.review('run-1')],
  ['run', (fugue) => fugue.run('run-1')],
  ['decide', (fugue) => fugue.decide(GATE, 'approve')],
];

describe('createFugueClient', () => {
  it('lists what is open, with its token, and follows no redirect with it', async () => {
    const open = { runId: 'run-1', opening: 'opening-1', openUntil: 9 };
    const { fugue, requests } = clientAnswered(200, data({ reviews: [{ ...open, dagId: 'd' }] }));
    expect(await fugue.openReviews()).toEqual({ ok: true, value: [open] });
    expect(requests).toMatchObject([
      {
        url: 'https://fugue.example/reviews',
        init: { method: 'GET', redirect: 'manual', headers: { Authorization: `Bearer ${TOKEN}` } },
      },
    ]);
  });

  it('sends a decision about exactly the review that was read, and a reason with a rejection', async () => {
    const { fugue, requests } = clientAnswered(200, data({ status: 'resuming' }));
    expect(await fugue.decide(GATE, 'approve')).toEqual({ ok: true, value: 'taken' });
    expect(await fugue.decide(GATE, 'reject')).toEqual({ ok: true, value: 'taken' });
    expect(requests.map(({ url }) => url)).toEqual(
      Array(2).fill('https://fugue.example/runs/run%2F1/approve'),
    );
    const gate = { nodeId: 'review', opening: 'opening-1' };
    expect(requests.map(({ init }) => JSON.parse(String(init?.body)))).toEqual([
      { decision: 'approve', ...gate },
      { decision: 'reject', reason: 'Rejected in Telegram', ...gate },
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
    expect(await clientAnswered(409, {}).fugue.review('r')).toEqual({ ok: true, value: null });
    expect(await clientAnswered(404, {}).fugue.run('r')).toEqual({
      ok: true,
      value: { kind: 'unknown' },
    });
    expect(await clientAnswered(409, {}).fugue.decide(GATE, 'approve')).toEqual({
      ok: true,
      value: 'over',
    });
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
      expect(await call(clientAnswered(302, '').fugue)).toEqual(
        refused(302, 'not an answer of Fugue'),
      );
      expect(await call(clientAnswered(500, '<html>').fugue)).toEqual(
        refused(500, 'not an answer of Fugue'),
      );
    },
  );

  it.each(calls.slice(0, 3))(
    '%s: a successful answer of another shape is a failure',
    async (_name, call) => {
      expect(await call(clientAnswered(200, data(null)).fugue)).toMatchObject({ ok: false });
    },
  );

  it.each(calls)('%s: a request that fails says so, without the token', async (_name, call) => {
    const fugue = createFugueClient({ url: 'https://fugue.example', token: TOKEN }, () =>
      Promise.reject(new TypeError(`cannot send ${TOKEN}`)),
    );
    expect(await call(fugue)).toEqual({
      ok: false,
      error: { kind: 'unreachable', detail: 'TypeError' },
    });
  });
});
