import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { paced, pkcePair } from './store-request.js';

it('asks once a second at most, and does not wait when a second has passed', async () => {
  let time = 5000;
  const at: number[] = [];
  const clock = {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
  const fetch = paced(async (url) => {
    at.push(time);
    time += Number(url);
    return new Response(url);
  }, clock);
  // The first answer takes 300 ms, the second 1,500 ms.
  for (const took of ['300', '1500', '0']) expect(await (await fetch(took)).text()).toBe(took);
  expect(at).toEqual([5000, 6000, 7500]);
});

it('makes another secret each time, with its hash', () => {
  const { verifier, challenge } = pkcePair();
  expect(verifier).toMatch(/^[\w-]{43,128}$/);
  expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
  expect(pkcePair().verifier).not.toBe(verifier);
});
