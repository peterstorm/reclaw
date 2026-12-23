import { z } from 'zod';
import type { AgentFailure } from './agent-failure.js';
import type { MailMessage } from './mail-message.js';
import type { GmailQuery } from './mail-search.js';
import type { Result } from './types.js';

/** A Gmail message id: hexadecimal, so it is safe in a URL path and in a log. */
export type GmailId = string & { readonly __brand: 'GmailId' };

export const gmailIdSchema = z
  .string()
  .regex(/^[0-9a-f]{1,32}$/i)
  .transform((raw) => raw as GmailId);

/** Why the mailbox gave no answer. Never carries text from Google or from an email. */
export type MailboxFailure =
  | { readonly kind: 'not-logged-in' }
  | { readonly kind: 'login-expired' }
  | { readonly kind: 'unavailable'; readonly detail: string };

/** All Reclaw can do with the mailbox: find messages and read one. */
export type Mailbox = Readonly<{
  /** Ids of the newest matching messages, newest first. */
  search: (query: GmailQuery, limit: number) => Promise<Result<readonly GmailId[], MailboxFailure>>;
  read: (id: GmailId) => Promise<Result<MailMessage, MailboxFailure>>;
}>;

/** Why an isolated model run gave no text. Never carries what the model or the CLI printed. */
export type IsolatedModelFailure =
  | { readonly kind: 'quota-exhausted' }
  /** The run started with a tool, an MCP server or a hook. Its output is discarded. */
  | { readonly kind: 'not-isolated' }
  /** Every further run would fail the same way: no login, no credit, no model or no CLI. */
  | { readonly kind: 'unusable'; readonly reason: AgentFailure['kind'] }
  | { readonly kind: 'failed'; readonly reason: AgentFailure['kind'] };

/** One model run with no tools, memory, files or session: fixed instructions in, text out. */
export type IsolatedModel = (
  instructions: string,
  input: string,
) => Promise<Result<string, IsolatedModelFailure>>;
