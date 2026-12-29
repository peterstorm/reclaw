import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type Contact,
  contactsMessage,
  contactsSince,
  isContactsReply,
  parseContacts,
} from './dotslash-contacts.js';
import { markdownToTelegramHtml } from './markdown-to-telegram.js';

const contact = (timestamp: string, email = 'sender@example.com'): Contact => ({
  email,
  message: 'Hi, I would like a quote',
  timestamp,
  ip: '203.0.113.7',
});

describe('parseContacts', () => {
  it('keeps a valid record as stored, extra fields and key order included', () => {
    const line =
      '{"timestamp":"2026-11-17T10:00:00Z","ip":"203.0.113.7","email":"a@b.c","message":"hi","userAgent":"curl"}';
    const { contacts, warnings } = parseContacts(line);
    expect(warnings).toEqual([]);
    expect(contacts).toHaveLength(1);
    expect(JSON.stringify(contacts[0])).toBe(line);
  });

  it('skips a record whose ip is not a string, and a line that is not JSON', () => {
    const valid = JSON.stringify(contact('2026-11-17T10:00:00Z'));
    const numericIp = JSON.stringify({ ...contact('2026-11-17T11:00:00Z'), ip: 2130706433 });
    const raw = [valid, 'not json {', numericIp, ''].join('\n');

    const { contacts, warnings } = parseContacts(raw);

    expect(contacts).toEqual([contact('2026-11-17T10:00:00Z')]);
    expect(warnings).toEqual([
      '[WARN] skipping a contacts.jsonl line that is not JSON',
      '[WARN] skipping a contact record without email, message, time and ip',
    ]);
  });

  it.each([
    ['timestamp', 5],
    ['timestamp', 'yesterday'],
    ['email', null],
    ['message', undefined],
  ])('skips a record whose %s is %s', (field, value) => {
    const line = JSON.stringify({ ...contact('2026-11-17T10:00:00Z'), [field]: value });
    expect(parseContacts(line).contacts).toEqual([]);
  });

  it('ignores blank lines and surrounding whitespace', () => {
    const line = JSON.stringify(contact('2026-11-17T10:00:00Z'));
    expect(parseContacts(`\n  ${line}  \n\n`)).toEqual({
      contacts: [contact('2026-11-17T10:00:00Z')],
      warnings: [],
    });
  });

  it('accounts for every non-blank line, and never echoes one in a warning', () => {
    const SKIP_WARNINGS = [
      '[WARN] skipping a contacts.jsonl line that is not JSON',
      '[WARN] skipping a contact record without email, message, time and ip',
    ];
    const line = fc.oneof(
      fc.string(),
      fc.emailAddress().map((email) => JSON.stringify({ email, message: 'hi', ip: 1 })),
      fc.emailAddress().map((email) => JSON.stringify(contact('2026-11-17T10:00:00Z', email))),
    );
    fc.assert(
      fc.property(fc.array(line), (lines) => {
        const { contacts, warnings } = parseContacts(lines.join('\n'));
        const nonBlank = lines
          .flatMap((l) => l.split('\n'))
          .filter((l) => l.trim().length > 0).length;
        expect(contacts.length + warnings.length).toBe(nonBlank);
        for (const warning of warnings) expect(SKIP_WARNINGS).toContain(warning);
      }),
    );
  });
});

describe('contactsSince', () => {
  it('returns the contacts after the cursor, oldest first, and advances the cursor to the newest', () => {
    const all = [
      contact('2026-11-17T12:00:00Z'),
      contact('2026-11-16T09:00:00Z'),
      contact('2026-11-17T08:00:00Z'),
    ];
    expect(contactsSince(all, '2026-11-17T00:00:00Z')).toEqual({
      fresh: [contact('2026-11-17T08:00:00Z'), contact('2026-11-17T12:00:00Z')],
      cursor: '2026-11-17T12:00:00Z',
    });
  });

  it('persists the newest valid timestamp even when the newest line is invalid', () => {
    const raw = [
      JSON.stringify(contact('2026-11-17T08:00:00Z')),
      JSON.stringify({ ...contact('2026-11-18T08:00:00Z'), ip: 7 }),
    ].join('\n');
    expect(contactsSince(parseContacts(raw).contacts, '2026-11-01T00:00:00Z').cursor).toBe(
      '2026-11-17T08:00:00Z',
    );
  });

  it('has no cursor when nothing is newer than it', () => {
    expect(contactsSince([contact('2026-11-01T00:00:00Z')], '2026-11-01T00:00:00Z')).toEqual({
      fresh: [],
      cursor: null,
    });
  });
});

describe('contactsMessage', () => {
  const htmlOf = (contacts: readonly Contact[]): string =>
    markdownToTelegramHtml(contactsMessage(contacts) ?? '');
  const reply = (text: string) =>
    ({ kind: 'text', messageId: 1, author: 'assistant', text, truncated: false }) as const;

  it('says who wrote, when in Copenhagen, and what they typed', () => {
    const typed = {
      ...contact('2026-12-29T21:14:00.000Z', 'ann@example.com'),
      message: 'Can you read &lt;our&gt; invoices &amp; receipts? It&#39;s urgent',
    };
    expect(htmlOf([typed]).replace('Tue, ', 'Tue ')).toBe(
      "📨 dotslash.dev: 1 new message\n\n<b>Tue 29 Dec, 22:14</b> <code>ann@example.com</code>\n<pre>Can you read &lt;our&gt; invoices &amp; receipts? It's urgent\n</pre>",
    );
  });

  it('says so when somebody left a phone number instead of an email address', () => {
    const phone = { ...contact('2026-12-29T21:14:00.000Z', ''), message: 'Phone: +4512345678' };
    expect(htmlOf([phone])).toContain('no email address\n<pre>Phone: +4512345678');
  });

  it('is null when nobody wrote', () => {
    expect(contactsMessage([])).toBeNull();
  });

  it('says how to read what it cut or left out', () => {
    const long = { ...contact('2026-12-29T21:14:00.000Z'), message: 'x'.repeat(601) };
    expect(htmlOf([{ ...long, message: 'x'.repeat(600) }])).not.toContain('kubectl');
    expect(htmlOf([long])).toContain('tail -n 1 /app/data/contacts.jsonl');
    const many = htmlOf(Array.from({ length: 50 }, () => long));
    expect(many).toContain('50 new messages');
    expect(many).toMatch(/…and \d+ more\./);
    expect(many).toContain('tail -n 50 /app/data/contacts.jsonl');
  });

  it('keeps every sender inside their own block, in one message that a reply is recognised by', () => {
    const hostile = fc.array(
      fc.constantFrom(
        '`',
        '```',
        '\n',
        '[x](https://evil.example)',
        '**',
        '</pre>',
        '&',
        '&lt;',
        '&amp;',
        '📨',
        'a',
        ' ',
      ),
      { maxLength: 800 },
    );
    const sender = fc.record({
      email: hostile.map((parts) => parts.join('')),
      message: fc.oneof(
        hostile.map((parts) => parts.join('')),
        fc.string({ maxLength: 9000 }),
      ),
      timestamp: fc.date({ noInvalidDate: true }).map((date) => date.toISOString()),
      ip: fc.ipV6(),
    });
    fc.assert(
      fc.property(fc.array(sender, { minLength: 1, maxLength: 12 }), (contacts) => {
        const text = contactsMessage(contacts) ?? '';
        const html = markdownToTelegramHtml(text);
        const outside = html
          .replace(/<pre>[^<]*<\/pre>/g, '#')
          .replace(/<code>[^<]*<\/code>/g, '@')
          .replace(/<b>[^<]*<\/b>/g, 'T');
        expect(outside).toMatch(
          /^📨 dotslash\.dev: \d+ new messages?(\n\nT (@|no email address)\n#)+(\n\n…and \d+ more\.)?(\n\nEverything: @)?$/,
        );
        expect(html.length).toBeLessThanOrEqual(4096);
        expect(text.length).toBeLessThanOrEqual(4096);
        expect(isContactsReply(reply(text))).toBe(true);
      }),
    );
  });

  it('takes only our own message for one about contacts', () => {
    expect(isContactsReply({ ...reply('📨 mine'), author: 'user' })).toBe(false);
    expect(isContactsReply(reply('Good morning 📨'))).toBe(false);
    expect(isContactsReply({ kind: 'non-text', messageId: 1, author: 'assistant' })).toBe(false);
  });
});
