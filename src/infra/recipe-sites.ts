// ─── Recipe sites adapter ─────────────────────────────────────────────────────
//
// Reads a page of one of the sites of `SITES`, one a second per site (ADR 0030). A redirect is not followed: it could
// lead anywhere.

import type { ReadPage } from '../core/recipe-sites.js';
import { err, ok } from '../core/types.js';
import type { HttpFetch } from './http-fetch.js';
import { paced, requestStore } from './store-request.js';

/** `fetchFor` gives a new pace, for one site. */
export const readRecipeSites = (fetchFor: () => HttpFetch = () => paced(fetch)): ReadPage => {
  const sites = new Map<string, HttpFetch>();
  return async (url) => {
    const { origin } = new URL(url);
    const visit = sites.get(origin) ?? fetchFor();
    sites.set(origin, visit);
    const answer = await requestStore(visit, url, {
      headers: { Accept: 'text/html', 'User-Agent': 'personal-recipe-reader/1.0' },
    });
    if (!answer.ok)
      return err({
        reason: answer.error.kind === 'unreachable' ? answer.error.message : answer.error.kind,
      });
    const { status, text } = answer.value;
    return status === 200 ? ok(text) : err({ reason: `HTTP ${status}` });
  };
};
