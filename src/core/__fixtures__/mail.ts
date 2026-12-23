import { type MailMessage, type ReadableMail, screenMail } from '../mail-message.js';
import { type MailPlan, parseMailPlan } from '../mail-search.js';
import { type GmailId, gmailIdSchema } from '../mailbox.js';
import { defined } from './defined.js';

export const gmailId = (raw: string): GmailId => gmailIdSchema.parse(raw);

export const makeMailMessage = (overrides: Partial<MailMessage> = {}): MailMessage => ({
  id: gmailId('a1'),
  from: 'kontakt@example-vvs.dk',
  fromName: 'Example VVS',
  subject: 'Re: Besøg',
  receivedAt: new Date('2026-12-18T09:00:00Z'),
  body: 'Hej\n\nVi kommer tirsdag den 5. januar mellem 8 og 10.\n\nMvh Example VVS',
  attachmentCount: 0,
  senderFailedChecks: false,
  ...overrides,
});

export const makeReadableMail = (overrides: Partial<MailMessage> = {}): ReadableMail => {
  const screened = screenMail(makeMailMessage(overrides));
  return defined(screened.ok ? screened.value : null, 'a readable mail');
};

/** A plan as the planner returns it, before parsing. */
export const rawPlan = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    from: ['elektriker'],
    words: ['eltavle'],
    after: null,
    before: null,
    hasAttachment: null,
    bill: false,
    ...overrides,
  });

export const makePlan = (overrides: Record<string, unknown> = {}): MailPlan => {
  const plan = parseMailPlan(rawPlan(overrides));
  return defined(plan.ok ? plan.value : null, 'a valid plan');
};

const encode = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');

/** A Gmail `messages.get` response with one body part per given type. */
export const gmailResponse = ({
  headers = {},
  html,
  plain,
  attachments = [],
}: {
  headers?: Record<string, string>;
  html?: string;
  plain?: string;
  attachments?: readonly string[];
}): unknown => ({
  id: 'a1',
  internalDate: '1766048400000',
  payload: {
    mimeType: 'multipart/mixed',
    filename: '',
    headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
    body: { size: 0 },
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          ...(plain !== undefined
            ? [{ mimeType: 'text/plain', filename: '', body: { data: encode(plain) } }]
            : []),
          ...(html !== undefined
            ? [{ mimeType: 'text/html', filename: '', body: { data: encode(html) } }]
            : []),
        ],
      },
      ...attachments.map((filename) => ({
        mimeType: 'text/plain',
        filename,
        body: { data: encode('attachment content') },
      })),
    ],
  },
});
