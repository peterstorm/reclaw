import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type Contact,
  type Mark,
  READ_COMMAND,
  contactsMessage,
  isContactsReply,
  parseContacts,
  report,
  serializeProgress,
  startingMark,
} from './dotslash-contacts.js';
import { markdownToTelegramHtml } from './markdown-to-telegram.js';

const stored = (timestamp: string, message = 'Hi, I would like a quote'): string =>
  JSON.stringify({ email: 'sender@example.com', message, timestamp, ip: '203.0.113.7' });

/** A contact, through the parser that production uses. */
const contact = (timestamp: string, fields: Partial<Contact> = {}): Contact => {
  const [parsed] = parseContacts(stored(timestamp)).contacts;
  if (parsed === undefined) throw new Error(`not a contact: ${timestamp}`);
  return { ...parsed, ...fields };
};

const mark = (newest: string, unreadable = 0): Mark => ({
  newest: contact(newest).timestamp,
  unreadable,
});

describe('parseContacts', () => {
  it('writes every time the same way, so that they can be compared', () => {
    const times = ['2026-11-17T10:00:00Z', '2026-11-17T11:00:00+01:00', '2026-11-17T10:00:00.000Z'];
    expect(
      parseContacts(times.map((t) => stored(t)).join('\n')).contacts.map((c) => c.timestamp),
    ).toEqual(times.map(() => '2026-11-17T10:00:00.000Z'));
  });

  it.each([
    ['timestamp', 5],
    ['timestamp', 'yesterday'],
    ['email', null],
    ['message', undefined],
  ])('takes no record whose %s is %s', (field, value) => {
    const line = JSON.stringify({ ...contact('2026-11-17T10:00:00Z'), [field]: value });
    expect(parseContacts(line)).toEqual({ contacts: [], unreadable: 1 });
  });

  it('accounts for every line that is not blank', () => {
    const line = fc.oneof(
      fc.string(),
      fc.constantFrom('', '  ', 'null', '{}', stored('2026-11-17T10:00:00Z')),
    );
    fc.assert(
      fc.property(fc.array(line), (lines) => {
        const file = lines.join('\n');
        const { contacts, unreadable } = parseContacts(file);
        const notBlank = file.split('\n').filter((each) => each.trim() !== '').length;
        expect(contacts.length + unreadable).toBe(notBlank);
      }),
    );
  });
});

describe('report', () => {
  const file = [
    stored('2026-11-17T12:00:00Z', 'LAST'),
    stored('2026-11-16T09:00:00Z', 'OLD'),
    'half a li',
    stored('2026-11-17T08:00:00Z', 'FIRST'),
  ].join('\n');

  it('tells what came after the mark, oldest first, and moves the mark to the newest', () => {
    const { message, end } = report(file, mark('2026-11-17T00:00:00Z', 1));
    expect(message).toMatch(/2 new messages[\s\S]*FIRST[\s\S]*LAST/);
    expect(message).not.toContain('OLD');
    expect(end).toEqual(mark('2026-11-17T12:00:00Z', 1));
    expect(report(file, end)).toEqual({ message: null, end });
  });

  it('counts lines that became unreadable, without repeating them', () => {
    const { message, end } = report(file, mark('2026-11-17T12:00:00Z'));
    expect(message).toContain('0 new messages\n\n1 new line in the file could not be read.');
    expect(message).toContain(READ_COMMAND);
    expect(message).not.toContain('half a li');
    expect(end.unreadable).toBe(1);
  });
});

describe('startingMark', () => {
  const at = (time: string) => new Date(`2026-12-29T${time}Z`);
  const [before, after] = [mark('2026-12-28T00:00:00Z'), mark('2026-12-29T05:00:00Z', 2)];
  const progress = serializeProgress(at('06:20:00'), before, after);

  it('is a week back when nothing was ever reported', () => {
    expect(startingMark(undefined, at('06:20:00'))).toEqual({
      ok: true,
      value: mark('2026-12-22T06:20:00Z'),
    });
  });

  it('is where the last run ended, or where it started when this may be its retry', () => {
    expect(startingMark(progress, at('06:21:00'))).toEqual({ ok: true, value: before });
    expect(startingMark(progress, at('07:20:00'))).toEqual({ ok: true, value: after });
  });

  it.each(['', 'zzz', '{}', '"2026-12-29T05:00:00Z"'])('refuses %j', (broken) => {
    expect(startingMark(broken, at('06:20:00')).ok).toBe(false);
  });
});

describe('contactsMessage', () => {
  const htmlOf = (contacts: readonly Contact[]): string =>
    markdownToTelegramHtml(contactsMessage(contacts) ?? '');
  const reply = (text: string) =>
    ({ kind: 'text', messageId: 1, author: 'assistant', text, truncated: false }) as const;

  it('says who wrote, when in Copenhagen, and what they typed', () => {
    const typed = contact('2026-12-29T21:14:00.000Z', {
      email: 'ann@example.com',
      message: 'Can you read &lt;our&gt; invoices &amp; receipts? It&#39;s urgent',
    });
    expect(htmlOf([typed]).replace('Tue, ', 'Tue ')).toBe(
      "📨 dotslash.dev: 1 new message\n\n<b>Tue 29 Dec, 22:14</b> <code>ann@example.com</code>\n<pre>Can you read &lt;our&gt; invoices &amp; receipts? It's urgent\n</pre>",
    );
  });

  it('says so when somebody left a phone number instead of an email address', () => {
    const phone = contact('2026-12-29T21:14:00.000Z', { email: '', message: 'Phone: +4512345678' });
    expect(htmlOf([phone])).toContain('no email address\n<pre>Phone: +4512345678');
  });

  it('shows an entity that somebody typed as they typed it', () => {
    const typed = contact('2026-12-29T21:14:00.000Z', {
      message: '&amp;lt;b&amp;gt; &quot;x&quot;',
    });
    expect(contactsMessage([typed])).toContain('\n&lt;b&gt; "x"\n');
  });

  it('is null when nobody wrote', () => {
    expect(contactsMessage([])).toBeNull();
  });

  it('says how to read what it cut or left out', () => {
    const whole = contact('2026-12-29T21:14:00.000Z', {
      email: 'e'.repeat(100),
      message: 'x'.repeat(600),
    });
    expect(htmlOf([whole])).not.toContain(READ_COMMAND);
    expect(htmlOf([{ ...whole, message: 'x'.repeat(601) }])).toContain(READ_COMMAND);
    expect(htmlOf([{ ...whole, email: 'e'.repeat(101) }])).toContain(READ_COMMAND);
  });

  it.each([1, 2, 50, 9999])('fits in one message with %i of the longest contacts', (n) => {
    const longest = contact('2026-12-29T21:14:00.000Z', {
      email: '&'.repeat(254),
      message: '&amp;'.repeat(10_000),
    });
    const html = htmlOf(Array.from({ length: n }, () => longest));
    expect(html.length).toBeLessThanOrEqual(4096);
    expect(html).toContain('<pre>');
    if (n > 1) expect(html).toContain(`…and ${n - 1} more.`);
  });

  it('does not cut a character in half', () => {
    const emoji = contact('2026-12-29T21:14:00.000Z', { message: `${'a'.repeat(598)}😀😀` });
    expect(contactsMessage([emoji])?.isWellFormed()).toBe(true);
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
      { maxLength: 800, size: 'max' },
    );
    const sender = fc.record({
      email: hostile.map((parts) => parts.join('')),
      message: fc.oneof(
        hostile.map((parts) => parts.join('')),
        fc.string({ maxLength: 9000, size: 'max' }),
      ),
      timestamp: fc
        .date({ noInvalidDate: true })
        .map((date) => contact(date.toISOString()).timestamp),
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
