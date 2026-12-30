import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { DAILY_HOUR } from '../../src/core/daily-spending.js';

it('runs at the hour that parts one day of news from the next', () => {
  const skill = readFileSync(new URL('daily-spending.yaml', import.meta.url), 'utf8');
  expect(skill).toContain(`\nschedule: "0 ${DAILY_HOUR} * * *"\n`);
});
