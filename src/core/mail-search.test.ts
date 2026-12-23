import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { defined } from './__fixtures__/defined.js';
import { makePlan, rawPlan } from './__fixtures__/mail.js';
import {
  type MailQuestion,
  interleave,
  isMailReply,
  mailHeader,
  parseMailPlan,
  parseMailQuestion,
  toGmailQueries,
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

describe('toGmailQueries', () => {
  it('searches senders and words apart, each narrowed by date and attachment', () => {
    const plan = makePlan({
      from: ['el', 'elektriker'],
      after: '2026-11-01',
      before: '2026-12-01',
      hasAttachment: true,
    });
    const narrowing = 'after:2026/11/01 before:2026/12/01 has:attachment';
    expect(toGmailQueries(plan)).toEqual([
      `{from:"el" from:"elektriker"} ${narrowing}`,
      `{"eltavle"} ${narrowing}`,
    ]);
  });

  it('can ask for mail without attachments', () => {
    for (const query of toGmailQueries(makePlan({ hasAttachment: false })))
      expect(query).toMatch(/ -has:attachment$/);
  });

  it('puts a search for bills first when the question is about one', () => {
    const [bills, ...rest] = toGmailQueries(makePlan({ bill: true }));
    expect(bills).toMatch(/^\{from:"elektriker" "eltavle"\} \{faktura .*receipt\}$/);
    expect(rest).toEqual(toGmailQueries(makePlan()));
  });

  it('leaves out an empty group', () => {
    expect(toGmailQueries(makePlan({ from: [] }))).toEqual(['{"eltavle"}']);
    expect(toGmailQueries(makePlan({ words: [] }))).toEqual(['{from:"elektriker"}']);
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
          const plan = parseMailPlan(rawPlan({ from: terms, words: terms }));
          fc.pre(plan.ok);
          if (!plan.ok) return;
          // What is left after the quoted terms is exactly the skeleton the code wrote.
          const [senders, words] = toGmailQueries(plan.value).map((query) =>
            query.replace(/"[^"]*"/g, '_'),
          );
          expect(senders).toMatch(/^\{from:_(?: from:_)*\}$/);
          expect(words).toMatch(/^\{_(?: _)*\}$/);
        },
      ),
    );
  });
});

describe('interleave', () => {
  const lists = fc.array(fc.array(fc.nat(20), { maxLength: 15 }), { maxLength: 4 });

  it('takes the lists in order within a turn', () => {
    expect(interleave([[1, 2], [3], [2, 4]])).toEqual([1, 3, 2, 4]);
  });

  it('keeps every item exactly once', () => {
    fc.assert(
      fc.property(lists, (input) => {
        const merged = interleave(input);
        expect(new Set(merged)).toEqual(new Set(input.flat()));
        expect(merged).toHaveLength(new Set(merged).size);
      }),
    );
  });

  it('never lets a long list hold back a short one', () => {
    fc.assert(
      fc.property(lists, (input) => {
        const merged = interleave(input);
        for (const list of input)
          list.forEach((item, turn) => {
            expect(merged.indexOf(item)).toBeLessThan((turn + 1) * input.length);
          });
      }),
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
