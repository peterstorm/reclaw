import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { reportIngest } from './ig-ingest-report.js';

const run = (saved: number, skipped: number, failed: unknown[] = []) => ({
  summary: { saved, skippedExisting: skipped, failed: failed.length },
  outcomes: [
    ...Array.from({ length: saved }, (_, i) => ({ kind: 'saved', shortCode: `s${i}` })),
    ...Array.from({ length: skipped }, (_, i) => ({
      kind: 'skipped-existing',
      shortCode: `k${i}`,
    })),
    ...failed,
  ],
});

describe('reportIngest', () => {
  it('is silent when nothing new came in (the usual week)', () => {
    expect(reportIngest('h', run(0, 20))).toEqual({ kind: 'silent' });
  });

  it('reports what was saved and that the roadmap folds it tonight', () => {
    expect(reportIngest('bashi_fuirkashi', run(3, 17))).toEqual({
      kind: 'message',
      text: 'Instagram: 3 new posts from @bashi_fuirkashi saved (17 already there). roadmap-relate folds them in tonight.',
    });
    expect(reportIngest('h', run(1, 0))).toMatchObject({
      text: expect.stringContaining('1 new post from'),
    });
  });

  it('names the first failures with their stage and counts the rest', () => {
    const failures = Array.from({ length: 5 }, (_, i) => ({
      kind: 'failed',
      shortCode: `f${i}`,
      stage: 'download',
      reason: 'HTTP 403',
    }));
    const out = reportIngest('h', run(0, 2, failures));
    expect(out).toMatchObject({ kind: 'message' });
    if (out.kind === 'message') {
      expect(out.text).toContain(
        '5 posts from @h failed: f0 (download: HTTP 403); f1 (download: HTTP 403); f2 (download: HTTP 403); and 2 more',
      );
      expect(out.text).not.toContain('new post');
    }
  });

  it('reports saved posts and failures together', () => {
    const out = reportIngest(
      'h',
      run(2, 0, [{ kind: 'failed', shortCode: 'x', stage: 'transcribe', reason: 'oom' }]),
    );
    expect(out.kind === 'message' && out.text.split('\n')).toHaveLength(2);
  });

  it('never goes silent on unreadable output', () => {
    for (const raw of [null, {}, { summary: { saved: 'many' } }, 'text']) {
      expect(reportIngest('h', raw).kind).toBe('message');
    }
  });

  it('is silent exactly when nothing was saved and nothing failed (property)', () => {
    fc.assert(
      fc.property(fc.nat(50), fc.nat(50), fc.nat(5), (saved, skipped, failed) => {
        const failures = Array.from({ length: failed }, () => ({ kind: 'failed' }));
        const out = reportIngest('h', run(saved, skipped, failures));
        expect(out.kind === 'silent').toBe(saved === 0 && failed === 0);
      }),
    );
  });
});
