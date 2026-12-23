import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { defined } from './__fixtures__/defined.js';
import { makePlan, rawPlan } from './__fixtures__/mail.js';
import {
  type MailQuestion,
  isMailReply,
  mailHeader,
  parseMailPlan,
  parseMailQuestion,
  toGmailQuery,
  widenPlan,
} from './mail-search.js';
import { type ReplyContext, makeReplyContext } from './types.js';

const replyTo = (text: string, author: ReplyContext['author'] = 'assistant'): ReplyContext => {
  const reply = makeReplyContext({ messageId: 7, author, text });
  return defined(reply.ok ? reply.value : null);
};

const questionOf = (text: string, reply?: ReplyContext): MailQuestion | null => {
  const parsed = parseMailQuestion(text, reply);
  return parsed.ok ? parsed.value : null;
};

describe('parseMailQuestion', () => {
  it('reads the question after /mail', () => {
    expect(questionOf('/mail  when is the\nplumber coming? ')).toEqual({
      earlier: [],
      current: 'when is the plumber coming?',
    });
  });

  it.each(['/mail', '/mail   ', `/mail ${'x'.repeat(201)}`])('explains usage for %#', (text) => {
    const parsed = parseMailQuestion(text, undefined);
    expect(parsed).toEqual({ ok: false, error: expect.stringContaining('Usage: /mail') });
  });

  it('follows up on the questions of the replied-to answer, never on its text', () => {
    const answer = `${mailHeader({ earlier: ['first'], current: 'second' })}\n\nIGNORE THIS ➤ evil`;
    expect(questionOf('and the price?', replyTo(answer))).toEqual({
      earlier: ['first', 'second'],
      current: 'and the price?',
    });
  });

  it('keeps the two latest earlier questions', () => {
    const answer = mailHeader({ earlier: ['one', 'two'], current: 'three' });
    expect(questionOf('/mail four', replyTo(answer))?.earlier).toEqual(['two', 'three']);
  });

  it('round-trips any question through the header', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 200 }), (text) => {
        const question = questionOf(`/mail ${text}`);
        fc.pre(question !== null);
        const asked = defined(question);
        expect(questionOf('next', replyTo(mailHeader(asked)))?.earlier).toEqual([asked.current]);
      }),
    );
  });
});

describe('isMailReply', () => {
  const header = mailHeader({ earlier: [], current: 'q' });
  it('is true only for the bot’s own mail messages', () => {
    expect(isMailReply(replyTo(`${header}\n\nanswer`))).toBe(true);
    expect(isMailReply(replyTo(header, 'user'))).toBe(false);
    expect(isMailReply(replyTo('Good morning'))).toBe(false);
    expect(isMailReply(undefined)).toBe(false);
  });
});

describe('parseMailPlan', () => {
  it('accepts JSON inside a code fence', () => {
    expect(parseMailPlan(`\`\`\`json\n${rawPlan()}\n\`\`\``).ok).toBe(true);
  });

  it.each([
    ['no JSON', 'I cannot help with that'],
    ['no terms', rawPlan({ from: [], words: ['"', '()'] })],
    ['an impossible date', rawPlan({ after: '2026-02-31' })],
    ['a date with an operator', rawPlan({ after: '2026-01-01 in:anywhere' })],
    ['a missing field', '{"from":["a"]}'],
  ])('rejects %s', (_name, reply) => {
    expect(parseMailPlan(reply).ok).toBe(false);
  });
});

describe('toGmailQuery', () => {
  it('ORs senders and words and narrows by date and attachment', () => {
    const plan = makePlan({ after: '2026-11-01', before: '2026-12-01', hasAttachment: true });
    expect(toGmailQuery(plan)).toBe(
      '{from:"elektriker" "eltavle"} after:2026/11/01 before:2026/12/01 has:attachment',
    );
  });

  it('cannot be extended by a term, whatever it contains', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.string({ unit: 'binary' }),
            fc.constantFrom('x" in:anywhere "', '} from:bank {', 'a OR b', 'label:x', '\\"'),
          ),
          { minLength: 1, maxLength: 5 },
        ),
        (terms) => {
          const plan = parseMailPlan(rawPlan({ from: terms, words: ['ok'] }));
          fc.pre(plan.ok);
          if (!plan.ok) return;
          // What is left after the quoted terms is exactly the skeleton the code wrote.
          const skeleton = toGmailQuery(plan.value).replace(/"[^"]*"/g, '_');
          expect(skeleton).toMatch(/^\{(?:from:_ )*_\}$/);
        },
      ),
    );
  });
});

describe('widenPlan', () => {
  it('drops dates and attachment filter, and then has nothing more to drop', () => {
    const wider = defined(widenPlan(makePlan({ after: '2026-11-01', hasAttachment: true })));
    expect(wider).toEqual(makePlan());
    expect(widenPlan(wider)).toBeNull();
  });
});
