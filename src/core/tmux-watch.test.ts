import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  agyConfig,
  claudeMenu,
  claudePermission,
  claudeQuestion,
  piOverwritten,
} from './__fixtures__/tmux-screens.js';
import { type Pane, type SeenPane, parsePanes, seePane } from './tmux-pane.js';
import {
  ASKS_FOR_MS,
  LONG_WORK_MS,
  NOTHING_WATCHED,
  type Notice,
  RESTS_FOR_MS,
  type Watch,
  lengthOf,
  noticeNote,
  told,
  watch,
} from './tmux-watch.js';

const paneOf = (id: number, command = 'claude'): Pane => {
  const panes = parsePanes(`%${id}\t${id}1\t0\t0\t0\t${command}\t/dev/loom\tRoadmap\n`);
  const [pane] = panes.ok ? panes.value : [];
  if (pane === undefined) throw new Error('no pane');
  return pane;
};
const EDGE = '─'.repeat(30);
const box = (text: string): string => `${EDGE}\n❯ ${text}\n${EDGE}\n`;
const RESTS = `● Done.\n${box('')}`;
const WRITES = `● Done.\n${box('half a thought')}`;
const works = (time: string): string =>
  `● Going on.\n\n✻ Baking… (${time} · ↓ 1k tokens)\n\n${box('')}`;
const pane = paneOf(1);
const S = 1_000;
const M = 60 * S;

/** Looks at one pane at each time, and tells what comes of it. */
function run(looks: readonly (readonly [at: number, screen: string | null])[], one = pane) {
  let known: Watch = NOTHING_WATCHED;
  const notices: { at: number; notice: Notice }[] = [];
  for (const [at, screen] of looks) {
    const looked = watch(known, [seePane(one, screen)], at);
    known = looked.watched;
    for (const notice of looked.notices) {
      notices.push({ at, notice });
      known = told(known, notice);
    }
  }
  return notices.map(({ at, notice }) => [at, notice.about] as const);
}

describe('an agent that asks', () => {
  it.each([
    ['a permission', claudePermission],
    ['a question', claudeQuestion],
  ])('is told of once when %s stands for a while', (_, screen) => {
    const looks = [0, ASKS_FOR_MS - 1, ASKS_FOR_MS, ASKS_FOR_MS + 10 * S, 60 * M];
    expect(run(looks.map((at) => [at, screen]))).toEqual([[ASKS_FOR_MS, { kind: 'asks' }]]);
  });

  it('is told of again for the next question', () => {
    const next = claudePermission.replace('touch', 'remove');
    expect(
      run([
        [0, claudePermission],
        [M, claudePermission],
        [2 * M, next],
        [3 * M, next],
      ]),
    ).toHaveLength(2);
  });

  it('is not told of when it was answered in time', () => {
    expect(
      run([
        [0, claudePermission],
        [30 * S, works('5s')],
        [2 * M, works('1m 35s')],
      ]),
    ).toEqual([]);
  });

  it('is told of once under a menu that cannot be read, however it changes', () => {
    const menu = (row: string) => `${row}\n  esc to cancel`;
    const looks = [
      [0, works('5s')],
      [M, menu('> One')],
      [2 * M, menu('> Two')],
      [9 * M, menu('> Three')],
    ] as const;
    expect(run(looks)).toEqual([[2 * M, { kind: 'asks' }]]);
  });

  it('is not told of under a menu that the user opened, but is when it was at work', () => {
    expect(
      run([
        [0, RESTS],
        [M, claudeMenu],
        [9 * M, claudeMenu],
      ]),
    ).toEqual([]);
    expect(
      run([
        [0, works('5s')],
        [M, claudeMenu],
        [2 * M, claudeMenu],
      ]),
    ).toEqual([[2 * M, { kind: 'asks' }]]);
  });
});

const says = (text: string) => `● ${text}\n\n✻ Worked for 20s · done 1:42 PM\n\n${box('')}`;
const ASKS = says('Shall I go on?');

describe('an agent that waits for its own agents', () => {
  const waits = (text: string, what = '2 background agents') =>
    `● ${text}\n\n✻ Worked for 20s · done 1:42 PM · ${what} still running\n\n${box('')}`;

  it('is not told of while they run, and once when all is done', () => {
    expect(
      run([
        [0, works('5s')],
        [12 * M, waits('They look at it.')],
        [30 * M, waits('They look at it.')],
        [31 * M, works('5s')],
        [32 * M, RESTS],
        [33 * M, RESTS],
        [60 * M, RESTS],
      ]),
    ).toEqual([[33 * M, { kind: 'done', workedMs: 32 * M + 5 * S }]]);
  });

  it('is never told of, however long it works and waits, until it rests, asks or stands in a menu', () => {
    const what = fc.constantFrom('1 monitor', '2 background agents', '1 shell, 1 MCP task');
    const busy = fc.oneof(
      fc.constantFrom(works('5s'), works('2h 3m 4s'), null),
      what.map((left) => waits('They look at it.', left)),
    );
    const looks = fc.array(fc.tuple(fc.integer({ min: 0, max: 60 * M }), busy), { maxLength: 20 });
    fc.assert(
      fc.property(looks, (steps) => {
        let at = 0;
        const timed = steps.map(([after, shown]) => {
          at += after;
          return [at, shown] as const;
        });
        expect(run(timed)).toEqual([]);
      }),
    );
  });

  it('is told of when it asks something meanwhile', () => {
    const asks = waits('They look at it. Shall I go on?', '1 monitor');
    expect(
      run([
        [0, works('5s')],
        [M, asks],
        [2 * M, asks],
        [40 * M, asks],
      ]),
    ).toEqual([[2 * M, { kind: 'asks-in-words' }]]);
  });

  it('is told of as done when only a shell runs, which can be a server', () => {
    const served = waits('It is up.', '1 shell');
    expect(
      run([
        [0, works('5s')],
        [12 * M, served],
        [13 * M, served],
      ]),
    ).toMatchObject([[13 * M, { kind: 'done' }]]);
  });

  it('is not told of when an extension of pi prints over its input box', () => {
    const pi = paneOf(1, 'pi');
    const busy = `Hello\n\n── ⠹ Working ${EDGE}\n\n${EDGE}\n`;
    const over = [M, 2 * M, 5 * M, 30 * M].map((at) => [at, piOverwritten] as const);
    const looks = [[0, busy] as const, ...over];
    expect(seePane(pi, piOverwritten).shows).toMatchObject({
      activity: { kind: 'working' },
      input: { kind: 'covered' },
    });
    expect(run(looks, pi)).toEqual([]);
  });

  it('is still told of when it stands in a menu, though its screen says that it works', () => {
    const asks = claudePermission.replace(/^/, '✶ Grooving… (3s)\n');
    expect(seePane(pane, asks).shows).toMatchObject({
      activity: { kind: 'working' },
      input: { menu: { kind: 'permission' } },
    });
    expect(
      run([
        [0, asks],
        [M, asks],
      ]),
    ).toEqual([[M, { kind: 'asks' }]]);
  });

  it('is still told of when it stands in a menu that cannot be read', () => {
    const agy = paneOf(1, 'agy');
    const busy = `⢿  Running command... 5s\n${EDGE}\n>\n${EDGE}\n`;
    expect(
      run(
        [
          [0, busy],
          [M, agyConfig],
          [2 * M, agyConfig],
        ],
        agy,
      ),
    ).toEqual([[2 * M, { kind: 'asks' }]]);
  });
});

describe('an agent whose answer ends with a question', () => {
  const IN_WORDS = { kind: 'asks-in-words' };

  it('is told of once, however short it worked', () => {
    expect(
      run([
        [0, works('5s')],
        [20 * S, ASKS],
        [79 * S, ASKS],
        [80 * S, ASKS],
        [60 * M, ASKS],
      ]),
    ).toEqual([[80 * S, IN_WORDS]]);
  });

  it('is told of for its question after long work', () => {
    expect(
      run([
        [0, works('5s')],
        [12 * M, ASKS],
        [13 * M, ASKS],
      ]),
    ).toEqual([[13 * M, IN_WORDS]]);
  });

  it('is told of when nobody saw it at work', () => {
    const old = says('All is done.');
    expect(
      run([
        [0, old],
        [5 * M, ASKS],
        [6 * M, ASKS],
      ]),
    ).toEqual([[6 * M, IN_WORDS]]);
    const next = says('And shall I push it?');
    expect(
      run([
        [0, old],
        [M, ASKS],
        [2 * M, ASKS],
        [3 * M, next],
        [4 * M, next],
      ]),
    ).toHaveLength(2);
  });

  it('is told of when its answer was not drawn yet at the first look', () => {
    const half = says('All is');
    expect(
      run([
        [0, works('5s')],
        [M, half],
        [M + 10 * S, ASKS],
        [2 * M + 10 * S, ASKS],
      ]),
    ).toHaveLength(1);
    const all = says('All is done.');
    expect(
      run([
        [0, works('5s')],
        [12 * M, half],
        [12 * M + 10 * S, all],
        [14 * M, all],
      ]),
    ).toEqual([[14 * M, { kind: 'done', workedMs: 12 * M + 5 * S }]]);
  });

  it('is not told of when it is old, answered in time, or written to', () => {
    expect(
      run([
        [0, ASKS],
        [60 * M, ASKS],
      ]),
    ).toEqual([]);
    expect(
      run([
        [0, works('5s')],
        [M, ASKS],
        [90 * S, works('3s')],
        [3 * M, works('2m')],
      ]),
    ).toEqual([]);
    const draft = ASKS.replace('❯ ', '❯ yes, and');
    expect(
      run([
        [0, works('5s')],
        [M, ASKS],
        [90 * S, draft],
        [2 * M, ASKS],
        [60 * M, ASKS],
      ]),
    ).toEqual([]);
  });

  it('is not told of again after a look at which its answer was not to be seen, or not all of it', () => {
    const long = says('All is done.\n  Shall I go on?');
    for (const odd of [box(''), RESTS, ASKS]) {
      expect(
        run([
          [0, works('5s')],
          [M, long],
          [2 * M, long],
          [3 * M, odd],
          [5 * M, odd],
          [6 * M, long],
          [9 * M, long],
        ]),
      ).toEqual([[2 * M, IN_WORDS]]);
    }
  });

  it('gives its question a minute of its own', () => {
    expect(
      run([
        [0, works('5s')],
        [M, says('All is done.')],
        [9 * M, ASKS],
        [9 * M + 59 * S, ASKS],
        [10 * M, ASKS],
      ]),
    ).toEqual([[10 * M, IN_WORDS]]);
  });

  it('is told of as done once, whatever changes on its screen', () => {
    const count = (n: number) => says(`Up for ${n} s.`);
    expect(
      run([
        [0, works('5s')],
        [12 * M, count(1)],
        [12 * M + 30 * S, count(2)],
        [13 * M, count(3)],
        [14 * M, count(4)],
        [16 * M, count(5)],
      ]),
    ).toEqual([[13 * M, { kind: 'done', workedMs: 12 * M + 5 * S }]]);
  });

  it('is not told of again when its pane changes its size', () => {
    const narrow = ASKS.replace('Shall I go', 'Shall I\n  go');
    expect(
      run([
        [0, works('5s')],
        [M, ASKS],
        [2 * M, ASKS],
        [3 * M, narrow],
        [9 * M, narrow],
      ]),
    ).toHaveLength(1);
  });
});

describe('an agent that is done', () => {
  it('is told of after long work, once it rested for a while', () => {
    const looks = [
      [0, works('5s')],
      [12 * M, RESTS],
      [12 * M + RESTS_FOR_MS, RESTS],
      [30 * M, RESTS],
    ] as const;
    expect(run(looks)).toEqual([[13 * M, { kind: 'done', workedMs: 12 * M + 5 * S }]]);
  });

  it('counts the time that the agent says, which reclaw may not have seen', () => {
    expect(
      run([
        [0, works('2h 24m 3s')],
        [10 * S, RESTS],
        [2 * M, RESTS],
      ]),
    ).toEqual([[2 * M, { kind: 'done', workedMs: 144 * M + 10 * S }]]);
  });

  it('is not told of after short work, at the first look, or when somebody writes there', () => {
    expect(
      run([
        [0, works('5s')],
        [LONG_WORK_MS - 6 * S, RESTS],
        [30 * M, RESTS],
      ]),
    ).toEqual([]);
    expect(
      run([
        [0, RESTS],
        [30 * M, RESTS],
      ]),
    ).toEqual([]);
    expect(
      run([
        [0, works('5s')],
        [12 * M, RESTS],
        [12 * M + S, WRITES],
        [30 * M, RESTS],
      ]),
    ).toEqual([]);
  });

  it('does not count the time that it waited for an answer', () => {
    const asked = [
      [0, works('5s')],
      [6 * M, claudePermission],
      [26 * M, works('1s')],
    ] as const;
    expect(run([...asked, [31 * M, RESTS], [32 * M, RESTS]]).at(-1)).toEqual([
      32 * M,
      { kind: 'done', workedMs: 11 * M + 5 * S },
    ]);
    expect(run([...asked, [28 * M, RESTS], [40 * M, RESTS]])).toEqual([]);
  });

  it('is not told of when it goes on by itself', () => {
    expect(
      run([
        [0, works('5s')],
        [12 * M, RESTS],
        [12 * M + 30 * S, works('1s')],
        [14 * M, works('2m')],
      ]),
    ).toEqual([]);
  });
});

describe('watch', () => {
  it('keeps what it knows when a screen cannot be read', () => {
    expect(
      run([
        [0, claudePermission],
        [30 * S, null],
        [M, claudePermission],
      ]),
    ).toHaveLength(1);
  });

  it('knows nothing of other programs, and forgets a pane that is gone', () => {
    const seen: readonly SeenPane[] = [
      seePane(paneOf(2, 'zsh'), claudePermission),
      seePane(pane, RESTS),
    ];
    const { watched } = watch(NOTHING_WATCHED, seen, 0);
    expect([...watched.keys()]).toEqual(['%1:11']);
    expect(watch(watched, [], 1).watched.size).toBe(0);
  });

  it('comes again with a notice that was not told', () => {
    const seen = [seePane(pane, claudePermission)];
    const first = watch(NOTHING_WATCHED, seen, 0).watched;
    const second = watch(first, seen, M);
    expect(second.notices).toHaveLength(1);
    expect(watch(second.watched, seen, M + S).notices).toHaveLength(1);
  });

  it('tells of nothing twice in a row without work or another question between', () => {
    const screen = fc.constantFrom(
      RESTS,
      WRITES,
      works('5s'),
      works('20m'),
      claudePermission,
      ASKS,
      says('And shall I push it?'),
      says('All is done.'),
      null,
    );
    const looks = fc.array(fc.tuple(fc.integer({ min: 0, max: 20 * M }), screen), {
      maxLength: 40,
    });
    fc.assert(
      fc.property(looks, (steps) => {
        let at = 0;
        const timed = steps.map(([after, shown]) => {
          at += after;
          return [at, shown] as const;
        });
        const notices = run(timed);
        for (const [i, [when]] of notices.entries()) {
          const before = notices[i - 1];
          if (before === undefined) continue;
          const known = timed.find(([t]) => t === before[0])?.[1];
          const between = timed
            .filter(([t]) => t >= before[0] && t <= when)
            .map(([, shown]) => shown);
          const isOther = (shown: string | null) => shown !== null && shown !== known;
          expect(between.some(isOther)).toBe(true);
        }
      }),
    );
  });
});

describe('the words', () => {
  it('reads how long an agent works', () => {
    expect([null, '', '45s', '3m 1s', '2h 24m'].map(lengthOf)).toEqual([
      0,
      0,
      45 * S,
      181 * S,
      144 * M,
    ]);
  });

  it('says what a notice is about', () => {
    const seen = seePane(pane, RESTS);
    expect(noticeNote({ seen, about: { kind: 'asks' } })).toBe('🔔 It waits for your answer.');
    expect(noticeNote({ seen, about: { kind: 'asks-in-words' } })).toContain('Reply to answer');
    expect(noticeNote({ seen, about: { kind: 'done', workedMs: 12 * M } })).toBe(
      '🏁 Done after 12m.',
    );
    expect(noticeNote({ seen, about: { kind: 'done', workedMs: 144 * M } })).toBe(
      '🏁 Done after 2h 24m.',
    );
  });
});
