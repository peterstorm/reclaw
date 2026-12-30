// ─── Enable Banking adapter ───────────────────────────────────────────────────
//
// The PSD2 aggregator in front of the bank. Free for the user's own accounts ("restricted"
// production app). API reference: https://enablebanking.com/docs/api/reference/

import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { BankGateway } from '../core/bank-ports.js';
import {
  type BankError,
  authorizationSchema,
  balancesSchema,
  consentSchema,
  parseBody,
  readApiError,
  transactionPageSchema,
} from '../core/bank.js';
import { errorMessage } from '../core/error-message.js';
import { type Result, err, ok } from '../core/types.js';
import type { HttpFetch } from './http-fetch.js';

const API = 'https://api.enablebanking.com';
const TOKEN_SECONDS = 600;
/** The answer waits for the bank itself. */
const REQUEST_TIMEOUT_MS = 90_000;
/** Stops a bank that never ends its paging; two years of one account is a few dozen pages. */
const MAX_PAGES = 500;

export type EnableBankingApp = {
  readonly appId: string;
  readonly redirectUrl: string;
  readonly privateKeyPem: string;
};

/** `app.json` ({appId, redirectUrl}) and `private.pem`, both outside the repository. */
const APP_DIR = join(homedir(), '.config', 'reclaw', 'enable-banking');

const appFileSchema = z.object({ appId: z.string().uuid(), redirectUrl: z.string().url() });

export async function loadEnableBankingApp(dir = APP_DIR): Promise<EnableBankingApp> {
  const raw: unknown = JSON.parse(await readFile(join(dir, 'app.json'), 'utf8'));
  const app = appFileSchema.parse(raw);
  return { ...app, privateKeyPem: await readFile(join(dir, 'private.pem'), 'utf8') };
}

const base64url = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

/** The app's own RS256 token; Enable Banking issues none. */
const signToken = (app: EnableBankingApp, now: Date): string => {
  const iat = Math.floor(now.getTime() / 1000);
  const header = { typ: 'JWT', alg: 'RS256', kid: app.appId };
  const claims = {
    iss: 'enablebanking.com',
    aud: 'api.enablebanking.com',
    iat,
    exp: iat + TOKEN_SECONDS,
  };
  const unsigned = `${base64url(header)}.${base64url(claims)}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(app.privateKeyPem);
  return `${unsigned}.${signature.toString('base64url')}`;
};

const readJson = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    // unread-failure: an HTML error page is null, which the status explains and no schema accepts
    return null;
  }
};

export const enableBankingGateway = (
  app: EnableBankingApp,
  deps: { readonly fetch: HttpFetch; readonly now: () => Date },
): BankGateway => {
  const call = async <S extends z.ZodTypeAny>(
    what: string,
    schema: S,
    path: string,
    post?: unknown,
  ): Promise<Result<z.output<S>, BankError>> => {
    const authorization = { Authorization: `Bearer ${signToken(app, deps.now())}` };
    try {
      const response = await deps.fetch(`${API}${path}`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(post === undefined
          ? { headers: authorization }
          : {
              method: 'POST',
              headers: { ...authorization, 'Content-Type': 'application/json' },
              body: JSON.stringify(post),
            }),
      });
      const body = await readJson(response);
      return response.ok ? parseBody(what, schema, body) : err(readApiError(response.status, body));
    } catch (thrown) {
      return err({ kind: 'unreachable', message: errorMessage(thrown) });
    }
  };

  return {
    startAuthorization: async (bank, state, validUntil) => {
      const started = await call('the authorization', authorizationSchema, '/auth', {
        access: { valid_until: validUntil.toISOString(), balances: true, transactions: true },
        aspsp: { name: bank.name, country: bank.country },
        state,
        redirect_url: app.redirectUrl,
        psu_type: 'personal',
      });
      return started.ok ? ok(started.value.url) : started;
    },

    openConsent: (code) => call('the consent', consentSchema, '/sessions', { code }),

    balances: (uid) =>
      call('the balances', balancesSchema, `/accounts/${encodeURIComponent(uid)}/balances`),

    transactions: async (uid, window) => {
      const query = new URLSearchParams(
        window.kind === 'history' ? { strategy: 'longest' } : { date_from: window.from },
      );
      const rows: unknown[] = [];
      const keys = new Set<string>();
      while (keys.size < MAX_PAGES) {
        const page = await call(
          'the transactions',
          transactionPageSchema,
          `/accounts/${encodeURIComponent(uid)}/transactions?${query}`,
        );
        if (!page.ok) return page;
        rows.push(...page.value.transactions);
        // An empty page with a key is not the end; a missing key is.
        const next = page.value.continuation_key;
        if (!next) return ok(rows);
        if (keys.has(next)) {
          return err({ kind: 'unreadable', what: 'the paging', issues: ['a key came twice'] });
        }
        keys.add(next);
        query.set('continuation_key', next);
      }
      return err({ kind: 'unreadable', what: 'the paging', issues: [`over ${MAX_PAGES} pages`] });
    },
  };
};
