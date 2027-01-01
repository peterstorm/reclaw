import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fallbackChain } from './__fixtures__/fallback-chain.js';
import type { AgentFailure } from './agent-failure.js';
import {
  type FailureScope,
  backendsInUse,
  chatFallbackNotice,
  describeChatFallback,
  failureScope,
  fallbackNotice,
  planFallback,
  primaryTarget,
  skillsWithInertFallback,
  withFallbackNotice,
} from './backend-fallback.js';
import {
  type AgentTarget,
  type ClaudeModel,
  NO_FALLBACK,
  makeAgentTarget,
  requestedModel,
  sameTarget,
} from './model-selection.js';
import { parseSkillConfig } from './skill-config.js';

const failure = (kind: AgentFailure['kind'], backend = 'claude'): AgentFailure => {
  if (kind === 'timeout') return { kind, backend, timeoutMs: 1_000 };
  if (kind === 'process-exit') return { kind, backend, exitCode: 1, detail: 'failure' };
  return { kind, backend, detail: 'failure' };
};

const SCOPES: readonly (readonly [AgentFailure['kind'], FailureScope])[] = [
  ['provider-quota-exhausted', 'backend'],
  ['provider-rate-limited', 'backend'],
  ['provider-unavailable', 'backend'],
  ['provider-authentication', 'backend'],
  ['provider-billing', 'backend'],
  // A missing CLI arrives as `configuration`, from the spawn or from systemd-run.
  ['configuration', 'backend'],
  ['spawn', 'backend'],
  ['model-unavailable', 'model'],
  ['timeout', 'task'],
  ['session-invalid', 'task'],
  ['input-write', 'task'],
  ['output-read', 'task'],
  ['process-exit', 'task'],
  ['protocol', 'task'],
  ['backend-reported', 'task'],
];

const piTarget = (raw: string): AgentTarget => {
  const target = makeAgentTarget('pi', raw);
  if (!target.ok) throw new Error(target.error.kind);
  return target.value;
};
const PI: AgentTarget = { backend: 'pi' };
const PI_COPILOT = piTarget('github-copilot/claude-sonnet-5.5:medium');
const PI_LOCAL = piTarget('desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max');
const CLAUDE: AgentTarget = { backend: 'claude' };
const SONNET: AgentTarget = { backend: 'claude', model: 'sonnet' as ClaudeModel };
const SONNET_THEN_PI = fallbackChain(SONNET, PI);

const sameFailureDomain = (a: AgentTarget, b: AgentTarget): boolean =>
  a.backend === b.backend &&
  (a.backend !== 'pi' || requestedModel(a)?.provider === requestedModel(b)?.provider);

const attempt = (target: AgentTarget, kind: AgentFailure['kind']) => ({
  target,
  failure: failure(kind, target.backend),
});

describe('failureScope', () => {
  it.each(SCOPES)('%s → %s', (kind, expected) => {
    expect(failureScope(failure(kind))).toBe(expected);
  });
});

describe('planFallback', () => {
  it('leaves a backend that is out of usage, whatever model it was on', () => {
    expect(planFallback([attempt(CLAUDE, 'provider-quota-exhausted')], SONNET_THEN_PI)).toEqual(PI);
  });

  it('tries another model on the same backend when only the model is refused', () => {
    expect(planFallback([attempt(CLAUDE, 'model-unavailable')], SONNET_THEN_PI)).toEqual(SONNET);
  });

  it('continues to another Pi provider when one provider is out of quota', () => {
    const chain = fallbackChain(PI_COPILOT, PI_LOCAL);
    expect(planFallback([attempt(PI_COPILOT, 'provider-quota-exhausted')], chain)).toEqual(
      PI_LOCAL,
    );
  });

  it('rules out every Pi target on the same provider, not the other provider', () => {
    const otherCopilot = piTarget('github-copilot/claude-opus-5.5');
    const chain = fallbackChain(PI_COPILOT, otherCopilot, PI_LOCAL);
    expect(planFallback([attempt(PI_COPILOT, 'provider-quota-exhausted')], chain)).toEqual(
      PI_LOCAL,
    );
  });

  it('falls back to Claude (with its pinned model) when Pi is unreachable', () => {
    expect(planFallback([attempt(PI, 'provider-unavailable')], SONNET_THEN_PI)).toEqual(SONNET);
  });

  it('remembers every earlier attempt', () => {
    expect(
      planFallback(
        [attempt(CLAUDE, 'provider-quota-exhausted'), attempt(PI, 'provider-rate-limited')],
        SONNET_THEN_PI,
      ),
    ).toBeNull();
  });

  it('keeps a task failure — rerunning it elsewhere would most likely repeat it', () => {
    expect(planFallback([attempt(CLAUDE, 'timeout')], SONNET_THEN_PI)).toBeNull();
  });

  it('does nothing without a configured fallback', () => {
    expect(planFallback([attempt(CLAUDE, 'provider-quota-exhausted')], NO_FALLBACK)).toBeNull();
  });

  it('never repeats a target, never returns to a backend that is down, and terminates', () => {
    const targets = fc.constantFrom(PI, PI_COPILOT, PI_LOCAL, CLAUDE, SONNET);
    const chains = fc
      .uniqueArray(targets, { comparator: sameTarget })
      .map((unique) => fallbackChain(...unique));
    const kinds = fc.array(fc.constantFrom(...SCOPES.map(([kind]) => kind)), {
      minLength: 5,
      maxLength: 5,
    });
    fc.assert(
      fc.property(targets, chains, kinds, (primary, chain, failures) => {
        const attempts: ReturnType<typeof attempt>[] = [];
        let next: AgentTarget | null = primary;
        for (const kind of failures) {
          if (next === null) break;
          const current: AgentTarget = next;
          expect(attempts.some((a) => sameTarget(a.target, current))).toBe(false);
          expect(
            attempts.some(
              (a) => failureScope(a.failure) === 'backend' && sameFailureDomain(a.target, current),
            ),
          ).toBe(false);
          attempts.push(attempt(current, kind));
          next = planFallback(attempts, chain);
          if (next !== null) {
            expect(chain).toContain(next);
            expect(failureScope(failure(kind))).not.toBe('task');
          }
        }
        expect(next).toBeNull();
      }),
    );
  });
});

describe('primaryTarget', () => {
  it("is the skill's own target, else the service backend", () => {
    expect(primaryTarget({}, 'pi')).toEqual(PI);
    expect(primaryTarget({ backend: 'pi' }, 'claude')).toEqual(PI);
    expect(primaryTarget({ backend: 'claude' }, 'pi')).toEqual(CLAUDE);
    expect(primaryTarget({ backend: 'claude', model: 'sonnet' as ClaudeModel }, 'pi')).toEqual(
      SONNET,
    );
    expect(primaryTarget(PI_LOCAL, 'claude')).toEqual(PI_LOCAL);
  });
});

const skill = (id: string, fields: string, body = 'promptTemplate: x') => {
  const parsed = parseSkillConfig(
    `name: x\n${body}\npermissionProfile: scheduled\n${fields}`,
    `${id}.yaml`,
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};

describe('backendsInUse', () => {
  it("is the service's backend, and all that skills run on or fall back to", () => {
    const sorted = (...args: Parameters<typeof backendsInUse>) =>
      [...backendsInUse(...args)].sort();
    expect(sorted('agy', [])).toEqual(['agy']);
    expect(sorted('pi', [skill('follows', '')])).toEqual(['pi']);
    expect(sorted('pi', [skill('pinned', 'backend: agy')])).toEqual(['agy', 'pi']);
    expect(sorted('pi', [skill('falls-back', 'fallback: [{ backend: claude }, agy]')])).toEqual([
      'agy',
      'claude',
      'pi',
    ]);
  });

  it('takes claude for an AGENT_BACKEND that is unset or unknown', () => {
    expect([...backendsInUse(undefined, [])]).toEqual(['claude']);
    expect([...backendsInUse('gemini', [])]).toEqual(['claude']);
  });

  it('counts no backend for a script skill, which runs in-process', () => {
    expect([...backendsInUse('pi', [skill('job', '', 'script: job.ts')])]).toEqual(['pi']);
  });
});

describe('skillsWithInertFallback', () => {
  const skills = [
    skill('sonnet-only', 'fallback: { backend: claude, model: sonnet }'),
    skill('both', 'fallback: [{ backend: claude, model: sonnet }, pi]'),
    skill('on-pi', 'backend: pi\nfallback: { backend: claude, model: sonnet }'),
    skill('none', ''),
  ];

  it('names skills whose every fallback is on the backend they run on', () => {
    expect(skillsWithInertFallback(skills, 'claude')).toEqual(['sonnet-only']);
    expect(skillsWithInertFallback(skills, 'pi')).toEqual([]);
  });
});

describe('fallbackNotice', () => {
  it('names the backend used and why', () => {
    const notice = fallbackNotice(
      {
        kind: 'provider-quota-exhausted',
        backend: 'claude',
        detail: "You've hit your session limit · resets 2:50pm",
      },
      PI,
    );
    expect(notice).toBe(
      "⚠️ Fallback: ran on pi — claude usage quota is exhausted: You've hit your session limit · resets 2:50pm",
    );
  });

  it('bounds a long diagnostic to one short line', () => {
    const notice = fallbackNotice(
      { kind: 'provider-unavailable', backend: 'pi', detail: 'x'.repeat(2_000) },
      SONNET,
    );
    expect(notice.length).toBeLessThan(200);
    expect(notice).not.toContain('\n');
    expect(notice.endsWith('…')).toBe(true);
  });
});

describe('chatFallbackNotice', () => {
  const unreachable: AgentFailure = {
    kind: 'provider-unavailable',
    backend: 'pi',
    detail: 'Connection error.: connect EHOSTUNREACH 192.168.0.80:8000',
  };

  it('is the plain fallback notice for a fresh turn: nothing was left behind', () => {
    expect(chatFallbackNotice(unreachable, { backend: 'claude' }, 'pi', false)).toBe(
      fallbackNotice(unreachable, { backend: 'claude' }),
    );
  });

  it('says nothing about context when another model on the same backend resumed the session', () => {
    const refused: AgentFailure = { kind: 'model-unavailable', backend: 'claude', detail: 'm' };
    expect(chatFallbackNotice(refused, SONNET, 'claude', true)).toBe(
      fallbackNotice(refused, SONNET),
    );
  });

  it('tells a resumed turn its context stayed behind, and how to get back to it', () => {
    const notice = chatFallbackNotice(unreachable, { backend: 'claude' }, 'pi', true);
    const [first, second] = notice.split('\n');
    expect(first).toBe(fallbackNotice(unreachable, { backend: 'claude' }));
    expect(second).toContain('did not carry over');
    expect(second).toContain('continue it on pi');
  });
});

describe('withFallbackNotice', () => {
  it('leaves an answer without a notice untouched', () => {
    fc.assert(fc.property(fc.string(), (output) => withFallbackNotice(null, output) === output));
  });

  it('puts the notice above the answer and keeps the answer whole', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string(), (notice, output) => {
        const text = withFallbackNotice(notice, output);
        expect(text.startsWith(notice)).toBe(true);
        expect(text.endsWith(output)).toBe(true);
      }),
    );
  });
});

describe('describeChatFallback', () => {
  it('names a missing, pinned, plain and inert fallback', () => {
    expect(describeChatFallback('pi', NO_FALLBACK)).toBe('[main] Chat fallback: none');
    expect(describeChatFallback('pi', fallbackChain(SONNET))).toBe(
      '[main] Chat fallback: claude (sonnet)',
    );
    expect(describeChatFallback('claude', SONNET_THEN_PI)).toBe(
      '[main] Chat fallback: claude (sonnet), then pi',
    );
    expect(describeChatFallback('claude', fallbackChain(CLAUDE))).toBe(
      '[main] Chat fallback: claude — inert when claude is down: no fallback on another backend',
    );
    expect(describeChatFallback('agy', fallbackChain(SONNET, PI_COPILOT, PI_LOCAL))).toBe(
      '[main] Chat fallback: claude (sonnet), then pi (github-copilot/claude-sonnet-5.5:medium), then pi (desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max)',
    );
  });
});
