// ─── Watching the Agents ──────────────────────────────────────────────────────
//
// Decides when an agent in tmux is worth a message: when it has asked something for a
// while, in a menu or at the end of its answer, and when it is done after a long time at
// work (ADR 0036). Pure: the desk looks
// at the panes, and hands what it saw and the time to `watch`.

import { match } from 'ts-pattern';
import type { Menu, MenuId } from './tmux-menu.js';
import type { PaneRef, SeenPane } from './tmux-pane.js';
import {
  type AgentScreen,
  type Ending,
  asksInWords,
  doingOf,
  isSameEnding,
} from './tmux-screen.js';

const MINUTE_MS = 60_000;
/** A question that stands this long is not being answered at the computer. */
export const ASKS_FOR_MS = 60_000;
/** An agent can go on by itself shortly after a turn, such as when a command in the background ends. */
export const RESTS_FOR_MS = 60_000;
/** What ends after less than this is awaited by somebody who sits there. */
export const LONG_WORK_MS = 10 * MINUTE_MS;

type Watched =
  | { readonly kind: 'works'; readonly since: number }
  | {
      readonly kind: 'asks';
      /** Tells one question from the next; null for a menu that cannot be read, where every change looks the same. */
      readonly question: MenuId | null;
      readonly since: number;
      /** Since when it was at work when it began to ask; null when it was not. */
      readonly workedSince: number | null;
      readonly isTold: boolean;
    }
  | {
      readonly kind: 'rests';
      readonly since: number;
      readonly workedMs: number;
      /**
       * How its answer ended when that was last seen. Another one means a turn that nobody saw at work,
       * or an answer that was not all drawn yet.
       */
      readonly ending: Ending;
      /** Also when it is known already, or somebody writes there. */
      readonly isTold: boolean;
    };

/** What is known of each agent, by its pane. */
export type Watch = ReadonlyMap<string, Watched>;
export const NOTHING_WATCHED: Watch = new Map();

export type Notice = {
  readonly seen: SeenPane;
  readonly about:
    | { readonly kind: 'asks' }
    /** Its answer ends with a question. */
    | { readonly kind: 'asks-in-words' }
    | { readonly kind: 'done'; readonly workedMs: number };
};

const keyOf = ({ id, pid }: PaneRef): string => `${id}:${pid}`;

const UNITS = { h: 60 * MINUTE_MS, m: MINUTE_MS, s: 1_000 } as const;

/** "2h 24m", as an agent says how long it works. */
export const lengthOf = (time: string | null): number =>
  [...(time ?? '').matchAll(/(\d+)([hms])/g)].reduce(
    (sum, [, count, unit]) => sum + Number(count) * UNITS[unit as keyof typeof UNITS],
    0,
  );

/** Since when it is at work, without the time that it waited for an answer; null when it was not. */
const workedSince = (before: Watched | undefined, now: number): number | null => {
  if (before?.kind === 'works') return before.since;
  if (before?.kind !== 'asks' || before.workedSince === null) return null;
  return before.workedSince + (now - before.since);
};

/** What is known of an agent that stands in a menu. */
function inMenu(before: Watched | undefined, menu: Menu | null, now: number): Watched {
  const question = menu?.id ?? null;
  if (before?.kind === 'asks' && before.question === question) return before;
  const since = workedSince(before, now);
  // The menu of a command that the user gave is open because the user sits there.
  const isAsked = (menu !== null && menu.kind !== 'choice') || since !== null;
  return { kind: 'asks', question, since: now, workedSince: since, isTold: !isAsked };
}

/** What is known of an agent that rests. */
function atRest(before: Watched | undefined, { input, ending }: AgentScreen, now: number): Watched {
  const isWrittenTo = input.kind !== 'empty';
  if (before?.kind !== 'rests') {
    // What rested before the first look is old, and what the user opened a menu in is known.
    const since = workedSince(before, now);
    const workedMs = since === null ? 0 : now - since;
    return { kind: 'rests', since: now, workedMs, ending, isTold: since === null || isWrittenTo };
  }
  // An ending that is not to be seen says nothing about the one that was.
  if (ending.kind === 'unknown' || isSameEnding(before.ending, ending)) {
    return isWrittenTo ? { ...before, isTold: true } : before;
  }
  return {
    kind: 'rests',
    // Only a question has to stand for a while: anything else that changes does not put off that it is done.
    since: asksInWords(ending) ? now : before.since,
    workedMs: before.isTold ? 0 : before.workedMs,
    ending,
    isTold: isWrittenTo,
  };
}

/** What is known of a pane after this look; null when no agent runs there. */
function next(before: Watched | undefined, { shows }: SeenPane, now: number): Watched | null {
  if (shows.kind === 'program') return null;
  // A look that failed says nothing.
  if (shows.kind === 'unseen') return before ?? null;
  const since = workedSince(before, now) ?? now;
  return (
    match(doingOf(shows))
      .returnType<Watched>()
      .with({ kind: 'works' }, ({ time }) => ({
        kind: 'works',
        since: Math.min(since, now - lengthOf(time)),
      }))
      // It needs nobody, and what it waits for is its work too.
      .with({ kind: 'goes-on' }, () => ({ kind: 'works', since }))
      .with({ kind: 'in-menu' }, ({ menu }) => inMenu(before, menu, now))
      .with({ kind: 'rests' }, () => atRest(before, shows, now))
      .exhaustive()
  );
}

const noticeOf = (watched: Watched, seen: SeenPane, now: number): Notice | null => {
  if (watched.kind === 'works' || watched.isTold || seen.shows.kind !== 'agent') return null;
  const standsFor = now - watched.since;
  if (watched.kind === 'asks') {
    return standsFor < ASKS_FOR_MS ? null : { seen, about: { kind: 'asks' } };
  }
  if (standsFor < RESTS_FOR_MS) return null;
  if (asksInWords(seen.shows.ending)) return { seen, about: { kind: 'asks-in-words' } };
  const { workedMs } = watched;
  return workedMs < LONG_WORK_MS ? null : { seen, about: { kind: 'done', workedMs } };
};

/** What is known after a look at all panes, and what the user should hear about. */
export function watch(
  before: Watch,
  panes: readonly SeenPane[],
  now: number,
): { readonly watched: Watch; readonly notices: readonly Notice[] } {
  const looks = panes.flatMap((seen) => {
    const watched = next(before.get(keyOf(seen.pane)), seen, now);
    return watched === null ? [] : [{ seen, watched }];
  });
  return {
    watched: new Map(looks.map(({ seen, watched }) => [keyOf(seen.pane), watched])),
    notices: looks.flatMap(({ seen, watched }) => noticeOf(watched, seen, now) ?? []),
  };
}

/** The same, once the user was told. A notice that is not told comes again with the next look. */
export function told(watched: Watch, { seen }: Notice): Watch {
  const key = keyOf(seen.pane);
  const one = watched.get(key);
  if (one === undefined || one.kind === 'works') return watched;
  return new Map(watched).set(key, { ...one, isTold: true });
}

const describeLength = (ms: number): string => {
  const minutes = Math.round(ms / MINUTE_MS);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

/** What a notice says above the screen. */
export const noticeNote = ({ about }: Notice): string =>
  match(about)
    .with({ kind: 'asks' }, () => '🔔 It waits for your answer.')
    .with({ kind: 'asks-in-words' }, () => '💬 It asks you something. Reply to answer.')
    .with({ kind: 'done' }, ({ workedMs }) => `🏁 Done after ${describeLength(workedMs)}.`)
    .exhaustive();
