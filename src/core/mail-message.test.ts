import { describe, expect, it } from 'vitest';
import { defined } from './__fixtures__/defined.js';
import { gmailResponse } from './__fixtures__/mail.js';
import {
  MAX_BODY_CHARS,
  type MailMessage,
  isAccountSecurityMail,
  parseGmailMessage,
} from './mail-message.js';

const parse = (response: unknown): MailMessage => {
  const parsed = parseGmailMessage(response);
  return defined(parsed.ok ? parsed.value : null, 'a parsed message');
};

describe('parseGmailMessage', () => {
  it('reads sender, subject, received time, body and attachments', () => {
    const message = parse(
      gmailResponse({
        headers: { From: '"Example VVS" <kontakt@example-vvs.dk>', Subject: 'Besøg' },
        plain: 'plain version',
        html: '<p>Vi kommer <b>tirsdag</b></p>',
        attachments: ['tilbud.txt'],
      }),
    );
    expect(message).toMatchObject({
      from: 'kontakt@example-vvs.dk',
      fromName: 'Example VVS',
      subject: 'Besøg',
      receivedAt: new Date(1766048400000),
      body: 'Vi kommer tirsdag',
      attachmentCount: 1,
    });
  });

  it('uses the plain version when the HTML shows nothing', () => {
    expect(parse(gmailResponse({ plain: 'hello', html: '<img src=x>' })).body).toBe('hello');
  });

  it('reads a part that is not UTF-8 as Western European', () => {
    const data = Buffer.from('Besøg på onsdag', 'latin1').toString('base64url');
    const raw = {
      id: 'a1',
      internalDate: '1',
      payload: { mimeType: 'text/plain', body: { data } },
    };
    expect(parse(raw).body).toBe('Besøg på onsdag');
  });

  it('takes the real address when the display name contains another', () => {
    const headers = { From: '"bank@bank.dk <bank@bank.dk>" <evil@evil.example>' };
    expect(parse(gmailResponse({ headers })).from).toBe('evil@evil.example');
  });

  it('cuts a very long body', () => {
    expect(parse(gmailResponse({ plain: 'x'.repeat(50_000) })).body).toHaveLength(MAX_BODY_CHARS);
  });

  it.each([
    ['another shape', { hello: 1 }],
    ['an id that is not a Gmail id', { id: '../x', internalDate: '1', payload: {} }],
  ])('rejects %s without quoting it', (_name, raw) => {
    expect(parseGmailMessage(raw)).toEqual({
      ok: false,
      error: 'message has an unexpected shape',
    });
  });

  it.each([
    ['dmarc=pass', 'mx.google.com; dkim=pass; spf=fail; dmarc=pass (p=REJECT)', false],
    ['dmarc=fail', 'mx.google.com; dkim=pass; spf=pass; dmarc=fail (p=NONE)', true],
    ['no DMARC but DKIM', 'mx.google.com; dkim=pass header.i=@a.dk; spf=softfail', false],
    ['nothing that passed', 'mx.google.com; spf=softfail', true],
    ['a header another server wrote', 'evil.example; dmarc=fail', false],
  ])('sender checks: %s', (_name, results, expected) => {
    const headers = { 'Authentication-Results': results };
    expect(parse(gmailResponse({ headers })).senderFailedChecks).toBe(expected);
  });

  it('does not flag a message without checks, such as one the user sent', () => {
    expect(parse(gmailResponse({})).senderFailedChecks).toBe(false);
  });
});

describe('isAccountSecurityMail', () => {
  it.each([
    'Your verification code is 123456',
    'Reset your password',
    'Din engangskode',
    'Nulstil din adgangskode',
    'New sign-in to your account',
    'G-123456 is your login code',
  ])('withholds "%s"', (subject) => {
    expect(isAccountSecurityMail({ subject, body: '' })).toBe(true);
  });

  it('looks at the start of the body too', () => {
    expect(isAccountSecurityMail({ subject: 'Hej', body: 'Use this one-time password: 1' })).toBe(
      true,
    );
  });

  it.each(['Besøg på tirsdag', 'Faktura 1234', 'Your order number is 5512', 'Rabatkode til dig'])(
    'lets "%s" through',
    (subject) => {
      expect(isAccountSecurityMail({ subject, body: 'Mvh Example VVS' })).toBe(false);
    },
  );
});
