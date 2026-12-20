import { describe, expect, it } from 'vitest';
import { draftIdFrom } from '../core/turn-stop.js';
import { createTurnStops } from './turn-stops.js';

const draft = draftIdFrom(42);
const other = draftIdFrom(43);

describe('createTurnStops', () => {
  it('aborts the registered turn when its chat and draft are stopped', () => {
    const stops = createTurnStops();
    const turn = stops.begin(7, draft);
    expect(turn.signal.aborted).toBe(false);
    expect(stops.stop(7, draft)).toBe(true);
    expect(turn.signal.aborted).toBe(true);
  });

  it('leaves other turns alone: a different draft or a different chat', () => {
    const stops = createTurnStops();
    const turn = stops.begin(7, draft);
    expect(stops.stop(7, other)).toBe(false);
    expect(stops.stop(8, draft)).toBe(false);
    expect(turn.signal.aborted).toBe(false);
  });

  it('reports false for a turn that already ended', () => {
    const stops = createTurnStops();
    const turn = stops.begin(7, draft);
    turn.end();
    expect(stops.stop(7, draft)).toBe(false);
    expect(turn.signal.aborted).toBe(false);
  });

  it('an old registration ending does not unregister a newer turn on the same key', () => {
    const stops = createTurnStops();
    const first = stops.begin(7, draft);
    const second = stops.begin(7, draft);
    first.end();
    expect(stops.stop(7, draft)).toBe(true);
    expect(second.signal.aborted).toBe(true);
  });
});
