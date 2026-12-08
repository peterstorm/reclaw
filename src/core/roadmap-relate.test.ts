import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_STATE,
  FOLD_BATCH,
  type MarkedSection,
  type Reel,
  type RelateFacts,
  type RelateState,
  SWEEP_AFTER_DAYS,
  SWEEP_TOLERANCE_MS,
  flagFeatured,
  markFolded,
  markMapped,
  markSwept,
  parseRelateState,
  pendingReels,
  planRelate,
  replaceSection,
  staleFeeds,
} from './roadmap-relate.js';

const reel = (shortCode: string, day = 1): Reel => ({
  shortCode,
  postedAt: `2026-09-${String(day).padStart(2, '0')}T12:00:00.000Z`,
});

const facts = (over: Partial<RelateFacts> = {}): RelateFacts => ({
  now: '2026-11-20T05:30:00.000Z',
  reels: [],
  roadmapHash: 'h1',
  repos: [
    { name: 'loom', sha: 'a1' },
    { name: 'fugue', sha: 'b1' },
  ],
  ...over,
});

/**
 * State as left by a mapping on `at` of the default facts, with a sweep just before the default
 * `now` so these tests see only folding and mapping.
 */
const mappedOn = (at: string, state: RelateState = EMPTY_STATE): RelateState =>
  markSwept(markMapped(state, facts({ now: at })), facts({ now: '2026-11-19T00:00:00.000Z' }));

const reelsArb = fc.uniqueArray(
  fc.record({
    shortCode: fc.stringMatching(/^[A-Za-z0-9_-]{5,11}$/),
    postedAt: fc
      .integer({ min: Date.parse('2026-01-01'), max: Date.parse('2026-12-31') })
      .map((ms) => new Date(ms).toISOString()),
  }),
  { selector: (r) => r.shortCode, maxLength: 120 },
);

describe('pendingReels', () => {
  it('is every reel not yet folded, oldest first, each once (property)', () => {
    fc.assert(
      fc.property(reelsArb, fc.nat(), (reels, cut) => {
        const folded = reels.slice(0, cut % (reels.length + 1)).map((r) => r.shortCode);
        const pending = pendingReels({ ...EMPTY_STATE, foldedReels: folded }, [...reels, ...reels]);
        expect(new Set(pending.map((r) => r.shortCode))).toEqual(
          new Set(reels.map((r) => r.shortCode).filter((c) => !folded.includes(c))),
        );
        expect(pending).toHaveLength(new Set(pending.map((r) => r.shortCode)).size);
        for (let i = 1; i < pending.length; i++) {
          expect(
            pending[i - 1]?.postedAt.localeCompare(pending[i]?.postedAt ?? ''),
          ).toBeLessThanOrEqual(0);
        }
      }),
    );
  });
});

describe('planRelate', () => {
  it('maps at once the first time, even with a fold backlog', () => {
    const many = Array.from({ length: FOLD_BATCH + 5 }, (_, i) => reel(`code${i}x`, (i % 28) + 1));
    const plan = planRelate(EMPTY_STATE, facts({ reels: many }));
    expect(plan).toMatchObject({
      kind: 'work',
      pendingAfter: 5,
      sweep: null,
      remap: { kind: 'never-mapped' },
    });
    if (plan.kind === 'work') expect(plan.fold).toHaveLength(FOLD_BATCH);
  });

  it('folds oldest first and defers remapping and sweeping while a backlog remains', () => {
    const many = Array.from({ length: FOLD_BATCH + 1 }, (_, i) => reel(`code${i}x`, (i % 28) + 1));
    const neverSwept = { ...mappedOn('2026-11-19T00:00:00.000Z'), swept: null };
    const plan = planRelate(neverSwept, facts({ reels: many, roadmapHash: 'h2' }));
    expect(plan).toMatchObject({ kind: 'work', pendingAfter: 1, sweep: null, remap: null });
  });

  it('remaps on the run that drains the backlog when the backlog changed the roadmap', () => {
    const mapped = mappedOn('2026-11-19T00:00:00.000Z');
    const last = [reel('lastone')];
    expect(planRelate(mapped, facts({ reels: last, roadmapHash: 'h2' }))).toMatchObject({
      kind: 'work',
      pendingAfter: 0,
      remap: { kind: 'roadmap-changed' },
    });
    // Reels that only enrich the source note leave the roadmap, and so the mapping, alone.
    expect(planRelate(mapped, facts({ reels: last }))).toMatchObject({
      kind: 'work',
      fold: last,
      remap: null,
    });
  });

  it('does nothing when nothing changed', () => {
    expect(planRelate(mappedOn('2026-11-19T00:00:00.000Z'), facts())).toEqual({
      kind: 'nothing-to-do',
    });
  });

  it('remaps when the roadmap text changed, however recently it was mapped', () => {
    const plan = planRelate(mappedOn('2026-11-20T05:00:00.000Z'), facts({ roadmapHash: 'h2' }));
    expect(plan).toMatchObject({ kind: 'work', fold: [], remap: { kind: 'roadmap-changed' } });
  });

  it('remaps for repo movement only once the mapping is a week old', () => {
    const moved = facts({
      repos: [
        { name: 'loom', sha: 'a2' },
        { name: 'fugue', sha: 'b1' },
      ],
    });
    expect(planRelate(mappedOn('2026-11-14T05:30:00.000Z'), moved)).toEqual({
      kind: 'nothing-to-do',
    });
    expect(planRelate(mappedOn('2026-11-13T05:30:00.000Z'), moved)).toMatchObject({
      kind: 'work',
      remap: { kind: 'repos-moved', repos: [{ name: 'loom', from: 'a1', to: 'a2' }] },
    });
  });

  it('counts a newly tracked repo as moved', () => {
    const added = facts({ repos: [...facts().repos, { name: 'cortex', sha: 'c1' }] });
    expect(planRelate(mappedOn('2026-11-01T00:00:00.000Z'), added)).toMatchObject({
      remap: { kind: 'repos-moved', repos: [{ name: 'cortex', from: null, to: 'c1' }] },
    });
  });

  it('sweeps the last fortnight the first time, without remapping for it', () => {
    const neverSwept = { ...mappedOn('2026-11-19T00:00:00.000Z'), swept: null };
    expect(planRelate(neverSwept, facts())).toEqual({
      kind: 'work',
      fold: [],
      pendingAfter: 0,
      sweep: { since: '2026-11-06T05:30:00.000Z' },
      remap: null,
    });
  });

  it('sweeps every third night, each window starting where the last one was planned', () => {
    const sweptOn = (at: string) =>
      markSwept(mappedOn('2026-11-19T00:00:00.000Z'), facts({ now: at }));
    // 2 days 22 h 59 min since the last sweep: not yet
    expect(planRelate(sweptOn('2026-11-17T06:31:00.000Z'), facts())).toEqual({
      kind: 'nothing-to-do',
    });
    // exactly three days minus the tolerance: due
    expect(planRelate(sweptOn('2026-11-17T06:30:00.000Z'), facts())).toMatchObject({
      kind: 'work',
      sweep: { since: '2026-11-17T06:30:00.000Z' },
    });
  });

  it('does not slip a night when the scheduler fires seconds early (regression, 2026-12-07)', () => {
    // swept at 21:00:23, the next run is planned at 21:00:09 three days later
    const swept = markSwept(
      mappedOn('2026-12-01T00:00:00.000Z'),
      facts({ now: '2026-12-01T21:00:23.488Z' }),
    );
    expect(planRelate(swept, facts({ now: '2026-12-04T21:00:09.663Z' }))).toMatchObject({
      kind: 'work',
      sweep: { since: '2026-12-01T21:00:23.488Z' },
    });
  });

  it('sweeps once the interval has passed, each window starting where the last ended (property)', () => {
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    const interval = SWEEP_AFTER_DAYS * 24 * 60 * 60_000 - SWEEP_TOLERANCE_MS;
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 9 * 24 * 60 }), { minLength: 1, maxLength: 40 }),
        (gapsMinutes) => {
          let state: RelateState = { ...EMPTY_STATE, swept: new Date(start).toISOString() };
          let covered = start;
          let at = start;
          for (const gap of gapsMinutes) {
            at += gap * 60_000;
            const now = facts({ now: new Date(at).toISOString() });
            const plan = planRelate(state, now);
            const sweep = plan.kind === 'work' ? plan.sweep : null;
            expect(sweep !== null).toBe(at - covered >= interval);
            if (sweep !== null) {
              expect(Date.parse(sweep.since)).toBe(covered);
              covered = at;
              state = markSwept(state, now);
            }
          }
        },
      ),
    );
  });

  it('never folds a reel twice and always makes progress (property)', () => {
    fc.assert(
      fc.property(reelsArb, (reels) => {
        let state: RelateState = mappedOn('2026-11-19T00:00:00.000Z');
        const seen = new Set<string>();
        for (let run = 0; run < reels.length / FOLD_BATCH + 2; run++) {
          const plan = planRelate(state, facts({ reels }));
          if (plan.kind === 'nothing-to-do') break;
          expect(plan.fold.length).toBeLessThanOrEqual(FOLD_BATCH);
          for (const r of plan.fold) {
            expect(seen.has(r.shortCode)).toBe(false);
            seen.add(r.shortCode);
          }
          state = markFolded(
            state,
            plan.fold.map((r) => r.shortCode),
          );
          if (plan.remap !== null) state = markMapped(state, facts({ reels }));
        }
        expect(seen.size).toBe(reels.length);
        expect(planRelate(state, facts({ reels }))).toEqual({ kind: 'nothing-to-do' });
      }),
    );
  });
});

describe('markFolded', () => {
  it('is idempotent (property)', () => {
    fc.assert(
      fc.property(fc.array(fc.string({ minLength: 1 })), (codes) => {
        const once = markFolded(EMPTY_STATE, codes);
        expect(markFolded(once, codes)).toBe(once);
        expect(new Set(once.foldedReels).size).toBe(once.foldedReels.length);
      }),
    );
  });
});

describe('replaceSection', () => {
  const section: MarkedSection = { start: '<!-- s:start -->', end: '<!-- s:end -->' };
  const textArb = fc.string().filter((s) => !s.includes('<!-- s:'));

  it('swaps only the marked span, and twice is the same as once (property)', () => {
    fc.assert(
      fc.property(textArb, textArb, textArb, textArb, (before, old, after, body) => {
        const note = `${before}${section.start}${old}${section.end}${after}`;
        const once = replaceSection(note, section, body);
        expect(once).toEqual({
          ok: true,
          value: `${before}${section.start}\n${body.trim()}\n${section.end}${after}`,
        });
        if (once.ok) expect(replaceSection(once.value, section, body)).toEqual(once);
      }),
    );
  });

  it.each([
    ['no markers', 'just text', 'body'],
    ['end before start', `${section.end} x ${section.start}`, 'body'],
    ['a forged marker in the body', `${section.start}${section.end}`, section.end],
  ])('refuses %s', (_, note, body) => {
    expect(replaceSection(note, section, body).ok).toBe(false);
  });
});

describe('parseRelateState', () => {
  it('round-trips a state through JSON', () => {
    const state = markFolded(mappedOn('2026-11-19T00:00:00.000Z'), ['abcde']);
    expect(parseRelateState(JSON.parse(JSON.stringify(state)))).toEqual({ ok: true, value: state });
  });

  it('reads state from before the source sweep as never swept', () => {
    expect(parseRelateState({ foldedReels: ['abcde'], mapped: null })).toEqual({
      ok: true,
      value: { foldedReels: ['abcde'], mapped: null, swept: null },
    });
  });

  it.each([
    [null],
    [{ foldedReels: 'x', mapped: null }],
    [{ foldedReels: [], mapped: { at: 'yesterday', roadmapHash: 'h', repos: [] } }],
    [{ foldedReels: [], mapped: { at: '2026-11-19T00:00:00Z', roadmapHash: '', repos: [] } }],
  ])('rejects %j', (raw) => {
    expect(parseRelateState(raw).ok).toBe(false);
  });
});

describe('staleFeeds', () => {
  const now = '2026-12-08T21:00:00.000Z';
  it('reports feeds quiet for 60 days and feeds that serve nothing, and only those', () => {
    expect(
      staleFeeds(
        [
          { source: 'fresh', newest: '2026-12-05T00:00:00.000Z' },
          { source: 'edge-59', newest: '2026-10-10T21:00:00.001Z' },
          { source: 'edge-60', newest: '2026-10-09T21:00:00.000Z' },
          { source: 'abandoned', newest: '2025-10-13T00:00:00.000Z' },
          { source: 'empty', newest: null },
        ],
        now,
      ),
    ).toEqual([
      { source: 'edge-60', newest: '2026-10-09T21:00:00.000Z', daysSince: 60 },
      { source: 'abandoned', newest: '2025-10-13T00:00:00.000Z', daysSince: 421 },
      { source: 'empty', newest: null, daysSince: null },
    ]);
  });

  it('never reports a feed with a recent item, whatever the threshold (property)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 59 }), (ageDays) => {
        const newest = new Date(Date.parse(now) - ageDays * 86_400_000).toISOString();
        expect(staleFeeds([{ source: 's', newest }], now)).toEqual([]);
      }),
    );
  });
});

describe('flagFeatured', () => {
  it('flags items the digest already showed, ignoring tracking params, fragments and trailing slashes', () => {
    const items = [
      { link: 'https://Example.com/post/?utm_source=x#top', title: 'a' },
      { link: 'https://example.com/other', title: 'b' },
    ];
    expect(flagFeatured(items, ['https://example.com/post'])).toEqual([
      { link: 'https://Example.com/post/?utm_source=x#top', title: 'a', inDigest: true },
      { link: 'https://example.com/other', title: 'b', inDigest: false },
    ]);
  });

  it('keeps every item and its order, and flags nothing for an empty digest (property)', () => {
    fc.assert(
      fc.property(fc.array(fc.webUrl(), { maxLength: 20 }), (links) => {
        const out = flagFeatured(
          links.map((link) => ({ link })),
          [],
        );
        expect(out.map((i) => i.link)).toEqual(links);
        expect(out.every((i) => !i.inDigest)).toBe(true);
      }),
    );
  });
});
