// One request to a store account, for the adapters of `StoreGateway`.

import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { errorMessage } from '../core/error-message.js';
import type { StoreError } from '../core/groceries.js';
import { type Result, err, ok } from '../core/types.js';
import { type HttpFetch, parseJson } from './http-fetch.js';

const REQUEST_TIMEOUT_MS = 30_000;

type StoreRequest = {
  readonly method?: 'POST';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
};

type StoreAnswer = {
  readonly status: number;
  /** Null when it was no JSON. */
  readonly body: unknown;
  /** The same as it came: Coop sends a receipt as a page. */
  readonly text: string;
  readonly setCookies: readonly string[];
};

/** Any answer is a success here: what a status means differs per store. */
export const requestStore = async (
  fetch: HttpFetch,
  url: string,
  request: StoreRequest,
): Promise<Result<StoreAnswer, StoreError>> => {
  try {
    const response = await fetch(url, {
      ...request,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'personal-receipt-reader/1.0',
        ...request.headers,
      },
      // A redirect is the login page or a queue, never an answer.
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    return ok({
      status: response.status,
      body: parseJson(text),
      text,
      setCookies: response.headers.getSetCookie(),
    });
  } catch (thrown) {
    return err({ kind: 'unreachable', message: errorMessage(thrown) });
  }
};

const GAP_MS = 1000;

/** The same requests, one a second at most: the first sync reads years, and the store is not ours. */
export const paced = (
  fetch: HttpFetch,
  clock = { now: (): number => Date.now(), sleep: (ms: number): Promise<unknown> => sleep(ms) },
): HttpFetch => {
  let free = 0;
  return async (url, init) => {
    const wait = free - clock.now();
    if (wait > 0) await clock.sleep(wait);
    free = clock.now() + GAP_MS;
    return fetch(url, init);
  };
};

/** A secret for one login (PKCE), and its hash, which goes ahead of it in the address. */
export const pkcePair = (): { readonly verifier: string; readonly challenge: string } => {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
