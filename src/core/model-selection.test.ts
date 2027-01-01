import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type AgentTarget,
  bareTarget,
  describeTarget,
  makeAgentTarget,
  makeClaudeModel,
  makeFallbackChain,
  requestedModel,
  resolveModelSelection,
  scheduledModelSelections,
} from './model-selection.js';
import { AGENT_BACKEND_NAMES } from './types.js';

const PI_DEFAULTS = { pi: { provider: 'desktop-vllm', model: 'glm-5.3-flash-qad2-tp2-v15:low' } };

describe('scheduledModelSelections', () => {
  it('replaces only the Pi model, keeping the provider', () => {
    expect(scheduledModelSelections(PI_DEFAULTS, 'claude-sonnet-5.5:medium')).toEqual({
      pi: { provider: 'desktop-vllm', model: 'claude-sonnet-5.5:medium' },
    });
  });

  it('is the chat defaults when no scheduled model is set', () => {
    expect(scheduledModelSelections(PI_DEFAULTS, undefined)).toBe(PI_DEFAULTS);
  });

  it('sets a Pi model even when no chat default exists', () => {
    expect(scheduledModelSelections({}, 'm')).toEqual({ pi: { model: 'm' } });
  });

  it('never touches the chat defaults and never reaches a Claude run', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (model) => {
        const scheduled = scheduledModelSelections(PI_DEFAULTS, model);
        expect(PI_DEFAULTS.pi.model).toBe('glm-5.3-flash-qad2-tp2-v15:low');
        expect(resolveModelSelection('pi', undefined, scheduled)?.model).toBe(model);
        expect(resolveModelSelection('pi', undefined, scheduled)?.provider).toBe('desktop-vllm');
        expect(resolveModelSelection('claude', undefined, scheduled)).toBeUndefined();
      }),
    );
  });
});

describe('resolveModelSelection', () => {
  it('applies the Pi service default to Pi runs', () => {
    expect(resolveModelSelection('pi', undefined, PI_DEFAULTS)).toEqual(PI_DEFAULTS.pi);
  });

  it('never leaks the Pi service default into a Claude run', () => {
    expect(resolveModelSelection('claude', undefined, PI_DEFAULTS)).toBeUndefined();
  });

  it('uses a requested Claude model on its own', () => {
    expect(resolveModelSelection('claude', { model: 'sonnet' }, PI_DEFAULTS)).toEqual({
      model: 'sonnet',
    });
  });

  it('lets a requested field override a default while keeping the others', () => {
    expect(resolveModelSelection('pi', { model: 'other' }, PI_DEFAULTS)).toEqual({
      provider: 'desktop-vllm',
      model: 'other',
    });
  });

  it('lets a requested Pi provider and model replace both service defaults', () => {
    expect(
      resolveModelSelection(
        'pi',
        { provider: 'github-copilot', model: 'claude-sonnet-5.5:medium' },
        PI_DEFAULTS,
      ),
    ).toEqual({ provider: 'github-copilot', model: 'claude-sonnet-5.5:medium' });
  });

  it('returns undefined (backend default) when nothing is configured or requested', () => {
    expect(resolveModelSelection('pi', undefined, {})).toBeUndefined();
    expect(resolveModelSelection('claude', undefined, {})).toBeUndefined();
  });
});

describe('makeAgentTarget', () => {
  it('takes a bare backend', () => {
    expect(makeAgentTarget('pi', undefined)).toEqual({ ok: true, value: { backend: 'pi' } });
    expect(makeAgentTarget('claude', undefined)).toEqual({
      ok: true,
      value: { backend: 'claude' },
    });
  });

  it('pins a Claude model', () => {
    expect(makeAgentTarget('claude', 'sonnet')).toEqual({
      ok: true,
      value: { backend: 'claude', model: 'sonnet' },
    });
  });

  it('pins a Pi model, with an optional provider prefix', () => {
    expect(makeAgentTarget('pi', 'claude-sonnet-5.5:medium')).toEqual({
      ok: true,
      value: { backend: 'pi', model: 'claude-sonnet-5.5:medium' },
    });
    expect(makeAgentTarget('pi', 'desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max')).toEqual({
      ok: true,
      value: {
        backend: 'pi',
        provider: 'desktop-vllm',
        model: 'deepseek-v4.1-flash-1214-duo-tp2:max',
      },
    });
  });

  it('refuses a model on agy: its model is service-wide', () => {
    expect(makeAgentTarget('agy', 'glm')).toEqual({
      ok: false,
      error: { kind: 'model-needs-claude-or-pi' },
    });
  });

  it.each([
    '',
    '--x',
    'desktop-vllm/',
    '/deepseek-v4.1-flash',
    'desktop vllm/model',
    'desktop-vllm/model extra',
    'desktop-vllm/a/b',
    'glm:',
    'a::b',
    'desktop-vllm/deepseek:heartbeat:high',
    'desktop-vllm/deepseek:2high',
  ])('refuses an invalid Pi target %j', (model) => {
    const target = makeAgentTarget('pi', model);
    expect(target.ok).toBe(false);
    if (!target.ok) expect(target.error.kind).toBe('invalid-pi-model');
  });

  it('refuses a Claude model the CLI could read as a flag', () => {
    const target = makeAgentTarget('claude', '--dangerously-skip-permissions');
    expect(target.ok).toBe(false);
    if (!target.ok) expect(target.error.kind).toBe('invalid-claude-model');
  });

  it('accepts Claude models only through makeClaudeModel, and never one on agy', () => {
    fc.assert(
      fc.property(fc.constantFrom(...AGENT_BACKEND_NAMES), fc.string(), (backend, model) => {
        const target = makeAgentTarget(backend, model);
        if (backend === 'claude') expect(target.ok).toBe(makeClaudeModel(model).ok);
        else if (backend === 'agy') expect(target.ok).toBe(false);
        else if (target.ok) {
          expect(target.value.backend).toBe('pi');
          expect(model.length).toBeGreaterThan(0);
          expect(model.startsWith('-')).toBe(false);
          expect(/\s/.test(model)).toBe(false);
        }
      }),
    );
  });
});

describe('bareTarget', () => {
  it('returns the bare target of each backend', () => {
    expect(bareTarget('claude')).toEqual({ backend: 'claude' });
    expect(bareTarget('pi')).toEqual({ backend: 'pi' });
    expect(bareTarget('agy')).toEqual({ backend: 'agy' });
  });

  it('rejects an unknown backend at runtime', () => {
    expect(() => bareTarget('openai' as never)).toThrow('unreachable');
  });
});

describe('describeTarget', () => {
  it('rejects an unknown backend at runtime instead of rendering undefined', () => {
    expect(() => describeTarget({ backend: 'openai' } as never)).toThrow('unreachable');
  });

  it('names agy', () => {
    expect(describeTarget({ backend: 'agy' })).toBe('agy');
  });

  it('rejects an unknown backend in requestedModel at runtime', () => {
    expect(() => requestedModel({ backend: 'openai' } as never)).toThrow('unreachable');
  });

  it('names a pinned Pi target with its provider and model', () => {
    const local = makeAgentTarget('pi', 'desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max');
    if (!local.ok) throw new Error(local.error.kind);
    expect(describeTarget(local.value)).toBe(
      'pi (desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max)',
    );
    const modelOnly = makeAgentTarget('pi', 'claude-sonnet-5.5:medium');
    if (!modelOnly.ok) throw new Error(modelOnly.error.kind);
    expect(describeTarget(modelOnly.value)).toBe('pi (claude-sonnet-5.5:medium)');
    expect(describeTarget({ backend: 'pi' })).toBe('pi');
  });
});

describe('makeFallbackChain', () => {
  const claude: AgentTarget = { backend: 'claude' };
  const sonnet = makeAgentTarget('claude', 'sonnet');
  if (!sonnet.ok) throw new Error(sonnet.error.kind);
  const piLocal = makeAgentTarget('pi', 'desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max');
  if (!piLocal.ok) throw new Error(piLocal.error.kind);

  it('keeps order, and tells two models on one backend apart', () => {
    const chain = makeFallbackChain([sonnet.value, claude, { backend: 'pi' }, piLocal.value]);
    expect(chain).toEqual({
      ok: true,
      value: [sonnet.value, claude, { backend: 'pi' }, piLocal.value],
    });
  });

  it('tells two Pi providers apart even when they share a model', () => {
    const copilotSonnet = makeAgentTarget('pi', 'github-copilot/claude-sonnet-5.5:medium');
    if (!copilotSonnet.ok) throw new Error(copilotSonnet.error.kind);
    const localSonnet = makeAgentTarget('pi', 'desktop-vllm/claude-sonnet-5.5:medium');
    if (!localSonnet.ok) throw new Error(localSonnet.error.kind);
    expect(makeFallbackChain([copilotSonnet.value, localSonnet.value])).toEqual({
      ok: true,
      value: [copilotSonnet.value, localSonnet.value],
    });
  });

  it('rejects a repeated target by name', () => {
    expect(makeFallbackChain([sonnet.value, { backend: 'pi' }, sonnet.value])).toEqual({
      ok: false,
      error: 'names claude (sonnet) more than once',
    });
    expect(makeFallbackChain([piLocal.value, piLocal.value])).toEqual({
      ok: false,
      error: 'names pi (desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max) more than once',
    });
  });
});

describe('makeClaudeModel', () => {
  it.each([
    'sonnet',
    'opus',
    'haiku',
    'opus[1m]',
    'claude-sonnet-5-5',
    'claude-haiku-4-5-20251001',
  ])('accepts %s', (raw) => {
    expect(makeClaudeModel(raw)).toEqual({ ok: true, value: raw });
  });

  it.each(['', '--dangerously-skip-permissions', '-m', 'sonnet extra', 'son;net', ' sonnet'])(
    'rejects %j',
    (raw) => {
      expect(makeClaudeModel(raw).ok).toBe(false);
    },
  );

  it('rejects a dotted Claude id, which the CLI refuses on every run', () => {
    const parsed = makeClaudeModel('claude-opus-5.5');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain('hyphens');
  });

  it('never accepts a value the CLI could parse as a flag or a second argument', () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const parsed = makeClaudeModel(raw);
        if (parsed.ok) {
          expect(parsed.value.startsWith('-')).toBe(false);
          expect(/\s/.test(parsed.value)).toBe(false);
          expect(parsed.value.length).toBeGreaterThan(0);
        }
      }),
    );
  });
});
