import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type EvolveDigest,
  type RawTranscriptSession,
  buildEvolveDigest,
  extractUserTurns,
  isConversationalSession,
  isCorrectionTurn,
  mineCorrections,
  mineToolTrigrams,
  sampleUserTurns,
} from './evolve-transcripts.js';

const PERSONA = 'You are a personal AI assistant. Be concise.';
const SCHEDULED = 'Reclaw scheduled skill run: daily-spending';

const lines = (...records: readonly unknown[]): string =>
  records.map((record) => JSON.stringify(record)).join('\n');

const claudeUser = (text: string, ts = '2026-12-30T10:00:00Z') => ({
  type: 'user',
  timestamp: ts,
  message: { content: text },
});

const claudeAssistant = (content: string | readonly unknown[], ts = '2026-12-30T10:00:01Z') => ({
  type: 'assistant',
  timestamp: ts,
  message: { content },
});

const claudeConversation = (
  id: string,
  records: readonly unknown[],
  systemPrompt: string | readonly string[] = [PERSONA],
): RawTranscriptSession => ({
  backend: 'claude',
  id,
  file: `${id}.jsonl`,
  rawJsonl: lines(
    { type: 'attachment', attachment: { type: 'prompt_snapshot', systemPrompt } },
    ...records,
  ),
});

const piSystem = (addendum: string) => ({
  type: 'message',
  message: { role: 'system', sections: { addendum } },
});

const piUser = (content: string | readonly unknown[], ts = '2026-12-30T10:00:00Z') => ({
  type: 'message',
  timestamp: ts,
  message: { role: 'user', content },
});

const piAssistant = (content: readonly unknown[], ts = '2026-12-30T10:00:01Z') => ({
  type: 'message',
  timestamp: ts,
  message: { role: 'assistant', content },
});

const piConversation = (
  id: string,
  records: readonly unknown[],
  addendum = PERSONA,
): RawTranscriptSession => ({
  backend: 'pi',
  id,
  file: `${id}.jsonl`,
  rawJsonl: lines(piSystem(addendum), ...records),
});

const agyUser = (content: string, createdAt = '2026-12-30T10:00:00Z') => ({
  source: 'USER_EXPLICIT',
  type: 'USER_INPUT',
  created_at: createdAt,
  content,
});

const agyAssistant = (
  content: string,
  createdAt = '2026-12-30T10:00:01Z',
  toolCalls?: readonly unknown[],
) => ({
  type: 'PLANNER_RESPONSE',
  created_at: createdAt,
  content,
  ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
});

const agySession = (
  id: string,
  records: readonly unknown[],
  agentName = '',
): RawTranscriptSession => ({
  backend: 'agy',
  id,
  file: `${id}.jsonl`,
  rawJsonl: lines(...records),
  agyAgentName: agentName,
});

const options = { generatedAt: '2026-12-31T00:00:00Z', windowDays: 7 } as const;

describe('isConversationalSession', () => {
  it('recognizes a Claude session by its prompt snapshot', () => {
    const session = claudeConversation('c1', [claudeUser('hello'), claudeAssistant('hi')]);
    expect(isConversationalSession(session)).toBe(true);
  });

  it('rejects Claude scheduled runs and sessions without the persona', () => {
    expect(
      isConversationalSession(
        claudeConversation('c2', [claudeUser('hello')], `${PERSONA}\n\n${SCHEDULED}`),
      ),
    ).toBe(false);
    expect(
      isConversationalSession(claudeConversation('c3', [claudeUser('hello')], 'You are a helper.')),
    ).toBe(false);
  });

  it('accepts legacy Claude sessions whose first user turn carries the persona prefix', () => {
    const legacy: RawTranscriptSession = {
      backend: 'claude',
      id: 'c4',
      file: 'c4.jsonl',
      rawJsonl: lines(claudeUser(`${PERSONA}\n---\n\nhello`)),
    };
    expect(isConversationalSession(legacy)).toBe(true);
  });

  it.each([
    'Classify relationships between memory pairs...',
    'You are a memory pruner...',
    'Extract memories from this Claude Code session...',
    'Extract memories from this session...',
    'Time: Monday, 2026-12-21\n\nStep 1: do it',
    'Today is Monday\n\nStep 1: do it',
  ])('rejects a Claude session whose first user turn is an internal prompt (%s)', (first) => {
    expect(isConversationalSession(claudeConversation('c5', [claudeUser(first)]))).toBe(false);
  });

  it('recognizes a Pi session by its system addendum', () => {
    const session = piConversation('p1', [piUser([{ type: 'text', text: 'hello' }])]);
    expect(isConversationalSession(session)).toBe(true);
  });

  it('rejects Pi scheduled runs, missing persona, and internal first turns', () => {
    const scheduled: RawTranscriptSession = {
      backend: 'pi',
      id: 'p2',
      file: 'p2.jsonl',
      rawJsonl: lines(
        piSystem(`${PERSONA}\n${SCHEDULED}`),
        piUser([{ type: 'text', text: 'hello' }]),
      ),
    };
    expect(isConversationalSession(scheduled)).toBe(false);
    const other: RawTranscriptSession = {
      backend: 'pi',
      id: 'p3',
      file: 'p3.jsonl',
      rawJsonl: lines(piSystem('helpful assistant'), piUser([{ type: 'text', text: 'hello' }])),
    };
    expect(isConversationalSession(other)).toBe(false);
    expect(
      isConversationalSession(
        piConversation('p4', [piUser([{ type: 'text', text: 'Time: Monday\nStep 1: run' }])]),
      ),
    ).toBe(false);
  });

  it('accepts legacy Pi sessions and rejects sessions with no user turn', () => {
    const legacy: RawTranscriptSession = {
      backend: 'pi',
      id: 'p5',
      file: 'p5.jsonl',
      rawJsonl: lines(piUser([{ type: 'text', text: `${PERSONA}\n---\n\nhello` }])),
    };
    expect(isConversationalSession(legacy)).toBe(true);
    const empty: RawTranscriptSession = {
      backend: 'pi',
      id: 'p6',
      file: 'p6.jsonl',
      rawJsonl: lines(piSystem(PERSONA)),
    };
    expect(isConversationalSession(empty)).toBe(false);
  });

  it('recognizes an agy conversation only for the reclaw agent with a real user request', () => {
    const normal = agySession(
      'a1',
      [agyUser('<USER_REQUEST>hello</USER_REQUEST><ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>')],
      'reclaw',
    );
    expect(isConversationalSession(normal)).toBe(true);

    const scheduled = agySession(
      'a2',
      [agyUser('<USER_REQUEST>hello</USER_REQUEST>')],
      'reclaw-scheduled',
    );
    expect(isConversationalSession(scheduled)).toBe(false);

    const helper = agySession('a3', [agyUser('<USER_REQUEST>hello</USER_REQUEST>')], 'helper');
    expect(isConversationalSession(helper)).toBe(false);

    const unset = agySession('a4', [agyUser('<USER_REQUEST>hello</USER_REQUEST>')]);
    expect(isConversationalSession(unset)).toBe(false);

    const internalOnly = agySession(
      'a5',
      [agyUser('<USER_REQUEST>Time: Monday, 2026-12-22\n\nStep 1: do it</USER_REQUEST>')],
      'reclaw',
    );
    expect(isConversationalSession(internalOnly)).toBe(false);

    const internalWithReply = agySession(
      'a5b',
      [
        agyUser('<USER_REQUEST>Today is Thursday\n\nStep 1: fetch data</USER_REQUEST>'),
        agyAssistant('Done.'),
        agyUser('<USER_REQUEST>thanks</USER_REQUEST>'),
      ],
      'reclaw',
    );
    expect(isConversationalSession(internalWithReply)).toBe(false);

    const noInputs = agySession('a6', [agyAssistant('hi')], 'reclaw');
    expect(isConversationalSession(noInputs)).toBe(false);
  });
});

describe('extractUserTurns', () => {
  it('reads Claude user turns and strips the legacy prefix from only the first turn', () => {
    const session = claudeConversation('c-turns', [
      claudeUser(`${PERSONA}\n---\n\nfirst question`),
      claudeAssistant('answer'),
      claudeUser('second question', '2026-12-30T10:00:02Z'),
    ]);
    const turns = extractUserTurns([session]);
    expect(turns.map((turn) => turn.text)).toEqual(['first question', 'second question']);
    expect(turns[0]).toEqual({
      ts: '2026-12-30T10:00:00Z',
      sid: 'c-turns',
      file: 'c-turns.jsonl',
      backend: 'claude',
      text: 'first question',
    });
  });

  it('joins Pi text blocks with newlines and strips a legacy first-turn prefix', () => {
    const session = piConversation('p-turns', [
      piUser(
        [
          { type: 'text', text: `${PERSONA}\n---\n\nfirst` },
          { type: 'image', data: 'x' },
          { type: 'text', text: 'continued' },
        ],
        '2026-12-30T10:00:00Z',
      ),
      piUser([{ type: 'text', text: 'second' }], '2026-12-30T10:00:02Z'),
    ]);
    const turns = extractUserTurns([session]);
    expect(turns.map((turn) => turn.text)).toEqual(['first\ncontinued', 'second']);
    expect(turns[0]?.file).toBe('p-turns.jsonl');
    expect(turns[0]?.backend).toBe('pi');
  });

  it('extracts only the USER_REQUEST body from agy steps', () => {
    const session = agySession(
      'a-turns',
      [
        agyUser(
          '<USER_REQUEST>\nhello there\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now',
          '2026-12-30T10:00:00Z',
        ),
        agyUser('bare request with no tags', '2026-12-30T10:00:05Z'),
        agyUser(
          '<USER_REQUEST>\nKeep literal </USER_REQUEST> tag inside prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>',
          '2026-12-30T10:00:06Z',
        ),
      ],
      'reclaw',
    );
    expect(extractUserTurns([session])).toEqual([
      {
        ts: '2026-12-30T10:00:00Z',
        sid: 'a-turns',
        file: 'a-turns.jsonl',
        backend: 'agy',
        text: 'hello there',
      },
      {
        ts: '2026-12-30T10:00:05Z',
        sid: 'a-turns',
        file: 'a-turns.jsonl',
        backend: 'agy',
        text: 'bare request with no tags',
      },
      {
        ts: '2026-12-30T10:00:06Z',
        sid: 'a-turns',
        file: 'a-turns.jsonl',
        backend: 'agy',
        text: 'Keep literal </USER_REQUEST> tag inside prompt',
      },
    ]);
  });

  it('strips a legacy Claude persona prefix for any body', () => {
    fc.assert(
      fc.property(fc.string(), (body) => {
        const session = claudeConversation('legacy-prop', [
          claudeUser(`${PERSONA}\n---\n\n${body}`),
        ]);
        const turns = extractUserTurns([session]);
        expect(turns).toHaveLength(1);
        expect(turns[0]?.text).toBe(body);
      }),
    );
  });
});

describe('session-stratified sampling', () => {
  const manyTurns = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      claudeUser(`question ${index}`, '2026-12-30T10:00:00Z'),
    );

  it('samples deterministically down to 200 turns across sessions', () => {
    const sessions = [
      claudeConversation('big-1', manyTurns(150)),
      claudeConversation('big-2', manyTurns(150)),
    ];
    const first = buildEvolveDigest(sessions, options);
    const second = buildEvolveDigest(sessions, options);
    expect(first.userTurnCount).toBe(300);
    expect(first.sampledUserTurnCount).toBe(200);
    expect(second).toEqual(first);
  });

  it('stratifies sampling proportionally across unbalanced sessions so small sessions survive', () => {
    const big = claudeConversation('big', manyTurns(250));
    const small = claudeConversation('small', manyTurns(5));
    const all = extractUserTurns([big, small]);
    const sampled = sampleUserTurns(all, 200);
    expect(sampled).toHaveLength(200);
    const bigCount = sampled.filter((turn) => turn.sid === 'big').length;
    const smallCount = sampled.filter((turn) => turn.sid === 'small').length;
    expect(smallCount).toBe(4);
    expect(bigCount).toBe(196);
  });

  it('keeps all turns when at most 200 exist', () => {
    const digest = buildEvolveDigest([claudeConversation('small', manyTurns(200))], options);
    expect(digest.userTurnCount).toBe(200);
    expect(digest.sampledUserTurnCount).toBe(200);
  });

  it('is deterministic and capped for any turn count', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 400 }), (count) => {
        const session = claudeConversation('prop', manyTurns(count));
        const digest = buildEvolveDigest([session], options);
        expect(digest.userTurnCount).toBe(count);
        expect(digest.sampledUserTurnCount).toBe(Math.min(count, 200));
        expect(digest.sampledUserTurnCount).toBeLessThanOrEqual(200);
        expect(buildEvolveDigest([session], options)).toEqual(digest);
      }),
    );
  });
});

describe('isCorrectionTurn', () => {
  it.each([
    'nope, that is not it',
    'Wrong answer.',
    'That is not what I asked',
    'Please redo it',
    'Use tabs instead',
    'You should have used pnpm',
    "you should've checked the tests",
    'you should not have pushed',
    'no, you should use the other file',
    'stop doing that always',
    'never do that instead',
  ])('recognizes a correction: %s', (text) => {
    expect(isCorrectionTurn(text)).toBe(true);
  });

  it.each([
    'No, the green one.',
    'Actually that reminds me of something.',
    'No EV can make those trips?',
    'We should go to the shop later.',
    'Stop at the station.',
    'Can you look at the logs?',
    'The wronged party left.',
    'yes please',
  ])('does not flag ordinary conversation: %s', (text) => {
    expect(isCorrectionTurn(text)).toBe(false);
  });
});

describe('mineCorrections', () => {
  it('pairs corrections with the immediately preceding non-empty assistant text on all backends', () => {
    const claude = claudeConversation('c-corr', [
      claudeUser('do it', '2026-12-30T10:00:00Z'),
      claudeAssistant([{ type: 'text', text: 'First answer.' }], '2026-12-30T10:00:01Z'),
      claudeAssistant('', '2026-12-30T10:00:02Z'),
      claudeUser('nope, wrong', '2026-12-30T10:00:03Z'),
    ]);
    const pi = piConversation('p-corr', [
      piAssistant([{ type: 'text', text: 'Pi answer.' }], '2026-12-30T10:00:00Z'),
      piAssistant([{ type: 'toolCall', name: 'bash' }], '2026-12-30T10:00:01Z'),
      piUser([{ type: 'text', text: 'instead use the other file' }], '2026-12-30T10:00:02Z'),
    ]);
    const agy = agySession(
      'a-corr',
      [
        agyAssistant('Agy answer.', '2026-12-30T10:00:00Z'),
        agyAssistant('', '2026-12-30T10:00:01Z', [{ name: 'run_command' }]),
        agyUser('<USER_REQUEST>That is not what I asked</USER_REQUEST>', '2026-12-30T10:00:02Z'),
      ],
      'reclaw',
    );

    expect(mineCorrections([claude, pi, agy])).toEqual([
      {
        ts: '2026-12-30T10:00:03Z',
        sid: 'c-corr',
        file: 'c-corr.jsonl',
        backend: 'claude',
        userText: 'nope, wrong',
        priorAssistantText: 'First answer.',
      },
      {
        ts: '2026-12-30T10:00:02Z',
        sid: 'p-corr',
        file: 'p-corr.jsonl',
        backend: 'pi',
        userText: 'instead use the other file',
        priorAssistantText: 'Pi answer.',
      },
      {
        ts: '2026-12-30T10:00:02Z',
        sid: 'a-corr',
        file: 'a-corr.jsonl',
        backend: 'agy',
        userText: 'That is not what I asked',
        priorAssistantText: 'Agy answer.',
      },
    ]);
  });

  it('leaves priorAssistantText null when no assistant has spoken yet', () => {
    const session = claudeConversation('c-none', [claudeUser('nope')]);
    expect(mineCorrections([session])[0]?.priorAssistantText).toBeNull();
  });

  it('honors the selected turns when given', () => {
    const session = claudeConversation('c-sample', [
      claudeAssistant('A1', '2026-12-30T10:00:00Z'),
      claudeUser('wrong one', '2026-12-30T10:00:01Z'),
      claudeAssistant('A2', '2026-12-30T10:00:02Z'),
      claudeUser('wrong two', '2026-12-30T10:00:03Z'),
    ]);
    const turns = extractUserTurns([session]);
    const second = turns[1];
    const corrections = mineCorrections([session], second === undefined ? [] : [second]);
    expect(corrections.map((correction) => correction.userText)).toEqual(['wrong two']);
    expect(corrections[0]?.priorAssistantText).toBe('A2');
  });

  it('matches each duplicate sampled turn at most as many times as selected', () => {
    const session = claudeConversation('c-dup', [
      claudeAssistant('A1', '2026-12-30T10:00:00Z'),
      claudeUser('wrong answer', '2026-12-30T10:00:01Z'),
      claudeAssistant('A2', '2026-12-30T10:00:02Z'),
      claudeUser('wrong answer', '2026-12-30T10:00:01Z'),
    ]);
    const [first] = extractUserTurns([session]);
    const corrections = mineCorrections([session], first === undefined ? [] : [first]);
    expect(corrections).toHaveLength(1);
    expect(corrections[0]?.priorAssistantText).toBe('A1');
  });

  it('ranks high-precision corrections ahead of noisy-directive matches before capping at 30', () => {
    const records: unknown[] = [];
    for (let index = 0; index < 32; index++) {
      records.push(claudeAssistant(`noisy answer ${index}`, '2026-12-30T10:00:00Z'));
      records.push(claudeUser(`no, you should change noisy ${index}`, '2026-12-30T10:00:01Z'));
    }
    records.push(claudeAssistant('exact answer', '2026-12-30T10:01:00Z'));
    records.push(claudeUser('nope, use sqlite instead', '2026-12-30T10:01:01Z'));
    const corrections = mineCorrections([claudeConversation('c-rank', records)]);
    expect(corrections).toHaveLength(30);
    expect(corrections[0]?.userText).toBe('nope, use sqlite instead');
    expect(corrections[0]?.priorAssistantText).toBe('exact answer');
  });

  it('caps corrections at 30', () => {
    const records: unknown[] = [];
    for (let index = 0; index < 35; index++) {
      records.push(claudeAssistant(`answer ${index}`, '2026-12-30T10:00:00Z'));
      records.push(claudeUser(`wrong ${index}`, '2026-12-30T10:00:01Z'));
    }
    const corrections = mineCorrections([claudeConversation('c-cap', records)]);
    expect(corrections).toHaveLength(30);
    expect(corrections[0]?.userText).toBe('wrong 0');
    expect(corrections[29]?.userText).toBe('wrong 29');
  });
});

describe('mineToolTrigrams', () => {
  const claudeToolSession = (id: string, tools: readonly string[]) =>
    claudeConversation(
      id,
      tools.map((name) => claudeAssistant([{ type: 'tool_use', name }])),
    );
  const piToolSession = (id: string, tools: readonly string[]) =>
    piConversation(
      id,
      tools.map((name) => piAssistant([{ type: 'toolCall', name }])),
    );
  const agyToolSession = (id: string, tools: readonly string[]) =>
    agySession(
      id,
      tools.map((name) => agyAssistant('', '2026-12-30T10:00:00Z', [{ name }])),
      'reclaw',
    );

  it('extracts, lowercases, collapses runs and counts trigrams per session on all backends', () => {
    const claude = claudeToolSession('tc', ['Bash', 'Bash', 'Read', 'Edit', 'Grep']);
    const pi = piToolSession('tp', ['bash', 'read', 'edit']);
    const agy = agyToolSession('ta', ['run_command', 'read_file', 'write_file']);

    const trigrams = mineToolTrigrams([claude, pi, agy]);

    expect(trigrams).toEqual([
      { sequence: 'bash read edit', count: 2, sessionCount: 2 },
      { sequence: 'read edit grep', count: 1, sessionCount: 1 },
      { sequence: 'run_command read_file write_file', count: 1, sessionCount: 1 },
    ]);
  });

  it('does not bleed trigrams across sessions or form them from collapsed runs', () => {
    const first = claudeToolSession('s1', ['Read', 'Write']);
    const second = claudeToolSession('s2', ['Bash']);
    expect(mineToolTrigrams([first, second])).toEqual([]);

    const repeated = claudeToolSession('s3', ['Bash', 'Bash', 'Bash', 'Read', 'Edit', 'Grep']);
    expect(mineToolTrigrams([repeated]).map((trigram) => trigram.sequence)).toEqual([
      'bash read edit',
      'read edit grep',
    ]);
  });

  it('counts total occurrences and distinct sessions separately', () => {
    const first = piToolSession('s1', ['read', 'write', 'edit', 'read', 'write', 'edit']);
    const second = piToolSession('s2', ['read', 'write', 'edit']);
    const trigrams = mineToolTrigrams([first, second]);
    expect(trigrams.find((trigram) => trigram.sequence === 'read write edit')).toEqual({
      sequence: 'read write edit',
      count: 3,
      sessionCount: 2,
    });
  });

  it('returns the 30 highest-count trigrams, tie-broken by sequence', () => {
    const tools = Array.from({ length: 34 }, (_, index) => `tool${index}`);
    const trigrams = mineToolTrigrams([piToolSession('many', tools)]);
    expect(trigrams).toHaveLength(30);
    expect(trigrams.every((trigram) => trigram.count === 1)).toBe(true);
    const sequences = trigrams.map((trigram) => trigram.sequence);
    expect(sequences).toEqual([...sequences].sort());
  });

  it('never creates a trigram outside a session and respects counts', () => {
    const sessionArb = fc.record({
      tools: fc.array(fc.constantFrom('a', 'b', 'c', 'd'), { maxLength: 8 }),
    });
    fc.assert(
      fc.property(fc.array(sessionArb, { maxLength: 5 }), (specs) => {
        const sessions = specs.map((spec, index) => piToolSession(`prop-${index}`, spec.tools));
        const trigrams = mineToolTrigrams(sessions);
        expect(trigrams.length).toBeLessThanOrEqual(30);
        for (const trigram of trigrams) {
          expect(trigram.count).toBeGreaterThanOrEqual(trigram.sessionCount);
          expect(trigram.sessionCount).toBeGreaterThanOrEqual(1);
          expect(trigram.sequence.split(' ')).toHaveLength(3);
        }
      }),
    );
  });
});

describe('buildEvolveDigest', () => {
  it('summarizes conversational sessions from all backends and excludes scheduled runs', () => {
    const claude = claudeConversation('c', [
      claudeUser('please fix it', '2026-12-30T10:00:00Z'),
      claudeAssistant(
        [
          { type: 'text', text: 'I fixed it.' },
          { type: 'tool_use', name: 'Bash' },
          { type: 'tool_use', name: 'Read' },
          { type: 'tool_use', name: 'Edit' },
        ],
        '2026-12-30T10:00:01Z',
      ),
      claudeUser('nope, wrong', '2026-12-30T10:00:02Z'),
    ]);
    const pi = piConversation('p', [
      piUser([{ type: 'text', text: 'hello' }], '2026-12-30T10:00:00Z'),
      piAssistant([{ type: 'text', text: 'Hi.' }], '2026-12-30T10:00:01Z'),
    ]);
    const agy = agySession(
      'a',
      [
        agyUser('<USER_REQUEST>check this</USER_REQUEST>', '2026-12-30T10:00:00Z'),
        agyAssistant('Checked.', '2026-12-30T10:00:01Z', [{ name: 'read_file' }]),
      ],
      'reclaw',
    );
    const scheduled = agySession(
      's',
      [agyUser('<USER_REQUEST>hello</USER_REQUEST>', '2026-12-30T10:00:00Z')],
      'reclaw-scheduled',
    );

    const digest: EvolveDigest = buildEvolveDigest([claude, pi, agy, scheduled], options);

    expect(digest.generatedAt).toBe('2026-12-31T00:00:00Z');
    expect(digest.windowDays).toBe(7);
    expect(digest.byBackend).toEqual({ claude: 1, pi: 1, agy: 1 });
    expect(digest.sessionCount).toBe(3);
    expect(digest.userTurnCount).toBe(4);
    expect(digest.sampledUserTurnCount).toBe(4);
    expect(digest.corrections).toHaveLength(1);
    expect(digest.corrections[0]?.priorAssistantText).toBe('I fixed it.');
    expect(digest.trigrams).toEqual([{ sequence: 'bash read edit', count: 1, sessionCount: 1 }]);
  });
});
