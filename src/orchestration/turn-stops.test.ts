import { describe, expect, it } from 'vitest';
import { turnIdFrom } from '../core/turn-stop.js';
import { createTurnStops } from './turn-stops.js';

const turn1 = turnIdFrom(42);
const turn2 = turnIdFrom(43);

describe('createTurnStops', () => {
  it('aborts the registered turn when its chat and turn1 are stopped', () => {
    const stops = createTurnStops();
    const turn = stops.begin(7, turn1);
    expect(turn.signal.aborted).toBe(false);
    expect(stops.stop(7, turn1)).toBe(true);
    expect(turn.signal.aborted).toBe(true);
  });

  it('leaves turn2 turns alone: a different turn1 or a different chat', () => {
    const stops = createTurnStops();
    const turn = stops.begin(7, turn1);
    expect(stops.stop(7, turn2)).toBe(false);
    expect(stops.stop(8, turn1)).toBe(false);
    expect(turn.signal.aborted).toBe(false);
  });

  it('reports false for a turn that already ended', () => {
    const stops = createTurnStops();
    const turn = stops.begin(7, turn1);
    turn.end();
    expect(stops.stop(7, turn1)).toBe(false);
    expect(turn.signal.aborted).toBe(false);
  });

  it('an old registration ending does not unregister a newer turn on the same key', () => {
    const stops = createTurnStops();
    const first = stops.begin(7, turn1);
    const second = stops.begin(7, turn1);
    first.end();
    expect(stops.stop(7, turn1)).toBe(true);
    expect(second.signal.aborted).toBe(true);
  });
});
