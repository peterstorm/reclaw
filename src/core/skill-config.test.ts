import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseSkillConfig, parseSkillDirectory } from './skill-config.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function validYaml(overrides: Record<string, unknown> = {}): string {
  const base = {
    name: 'Morning Briefing',
    schedule: '0 8 * * *',
    promptTemplate: 'Good morning! Today is {{date}}.',
    permissionProfile: 'scheduled',
    validityWindowMinutes: 30,
    timeout: 120,
    ...overrides,
  };
  // Build minimal YAML manually to avoid extra deps in tests. Keys mapped to
  // undefined are omitted — that is how a test removes a base key.
  return Object.entries(base)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => {
      if (typeof v === 'string') return `${k}: "${v}"`;
      if (v === null) return `${k}: null`;
      return `${k}: ${v}`;
    })
    .join('\n');
}

// ─── parseSkillConfig ─────────────────────────────────────────────────────────

describe('parseSkillConfig', () => {
  it('parses a valid YAML skill config', () => {
    const yaml = validYaml();
    const result = parseSkillConfig(yaml, '/workspace/skills/morning-briefing.yaml');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.id).toBe('morning-briefing');
      expect(result.value.name).toBe('Morning Briefing');
      expect(result.value.schedule).toBe('0 8 * * *');
      expect('promptTemplate' in result.value).toBe(true);
      if ('promptTemplate' in result.value) {
        expect(result.value.promptTemplate).toBe('Good morning! Today is {{date}}.');
      }
      expect(result.value.permissionProfile).toBe('scheduled');
      expect(result.value.validityWindowMinutes).toBe(30);
      expect(result.value.timeout).toBe(120);
      expect(result.value.environment).toEqual([]);
    }
  });

  it('derives skill id from filename without extension', () => {
    const yaml = validYaml();
    const result = parseSkillConfig(yaml, '/skills/hn-ai-digest.yaml');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.id).toBe('hn-ai-digest');
  });

  it('derives skill id from .yml extension too', () => {
    const yaml = validYaml();
    const result = parseSkillConfig(yaml, '/skills/my-skill.yml');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.id).toBe('my-skill');
  });

  it('accepts an explicit id that matches the filename', () => {
    const yaml = validYaml({ id: 'morning-briefing' });
    const result = parseSkillConfig(yaml, '/skills/morning-briefing.yaml');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.id).toBe('morning-briefing');
  });

  it('rejects an explicit id that disagrees with the filename', () => {
    const yaml = validYaml({ id: 'stale-old-name' });
    const result = parseSkillConfig(yaml, '/skills/morning-briefing.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('stale-old-name');
  });

  it('applies default validityWindowMinutes of 30', () => {
    // Field omitted from YAML — test with minimal valid YAML
    const r2 = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "chat"',
      '/skills/test-skill.yaml',
    );
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.value.validityWindowMinutes).toBe(30);
  });

  it('leaves timeout undefined when omitted, so the handler falls back to SCHEDULED_TIMEOUT_MS', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "chat"',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    // No schema default: an absent timeout must be undefined so scheduled-handler's
    // `skill.timeout ? ... : scheduledTimeoutMs` fallback (20 min) actually fires. A hard
    // 120 default here would silently cap every field-less skill at 2 minutes.
    if (r.ok) expect(r.value.timeout).toBeUndefined();
  });

  it('preserves an explicit timeout', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "chat"\ntimeout: 300',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.timeout).toBe(300);
  });

  it('parses an optional per-skill backend override', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: pi',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.backend).toBe('pi');
  });

  it('leaves backend undefined when omitted, so handlers use AGENT_BACKEND', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.backend).toBeUndefined();
  });

  it('rejects invalid per-skill backend values', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: openai',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('backend');
  });

  it('parses a Claude model pinned alongside backend: claude', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: claude\nmodel: sonnet',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toMatchObject({ backend: 'claude', model: 'sonnet' });
  });

  it('parses a Pi model pinned alongside backend: pi', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: pi\nmodel: "desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max"',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toMatchObject({
        backend: 'pi',
        provider: 'desktop-vllm',
        model: 'deepseek-v4.1-flash-1214-duo-tp2:max',
      });
    }
  });

  it('parses a Pi model without a provider, keeping the service provider', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: pi\nmodel: "claude-sonnet-5.5:medium"',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toMatchObject({ backend: 'pi', model: 'claude-sonnet-5.5:medium' });
      expect(r.value).not.toHaveProperty('provider');
    }
  });

  it('leaves model absent when omitted, so the CLI default applies', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: claude',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).not.toHaveProperty('model');
  });

  it.each([
    ['without an explicit backend', 'model: sonnet'],
    ['with backend: agy', 'backend: agy\nmodel: sonnet'],
  ])('rejects a model %s', (_case, fields) => {
    const r = parseSkillConfig(
      `name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\n${fields}`,
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('requires "backend: claude" or "backend: pi"');
  });

  it('rejects a model that would parse as a CLI flag', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: claude\nmodel: "--dangerously-skip-permissions"',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('invalid Claude model');
  });

  it.each([
    ['fallback: pi', [{ backend: 'pi' }]],
    ['fallback: { backend: pi }', [{ backend: 'pi' }]],
    [
      'fallback: [{ backend: claude, model: haiku }, pi]',
      [{ backend: 'claude', model: 'haiku' }, { backend: 'pi' }],
    ],
  ])('parses %s on a Claude skill', (field, expected) => {
    const r = parseSkillConfig(
      `name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: claude\nmodel: sonnet\n${field}`,
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.fallback).toEqual(expected);
  });

  it('parses a Claude fallback with its own pinned model on a Pi skill', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: pi\nfallback: { backend: claude, model: sonnet }',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.fallback).toEqual([{ backend: 'claude', model: 'sonnet' }]);
  });

  it('parses a Pi fallback with and without a pinned provider', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: claude\nmodel: sonnet\nfallback: [{ backend: pi, model: "claude-sonnet-5.5:medium" }, { backend: pi, model: "desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max" }]',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.fallback).toEqual([
        { backend: 'pi', model: 'claude-sonnet-5.5:medium' },
        {
          backend: 'pi',
          provider: 'desktop-vllm',
          model: 'deepseek-v4.1-flash-1214-duo-tp2:max',
        },
      ]);
    }
  });

  it.each([
    ['the skill’s own backend', 'backend: claude\nfallback: claude', 'own backend and model'],
    [
      'the skill’s own backend and model later in the list',
      'backend: claude\nmodel: sonnet\nfallback: [pi, { backend: claude, model: sonnet }]',
      'own backend and model',
    ],
    ['a repeated target', 'fallback: [pi, pi]', 'names pi more than once'],
    ['an empty list', 'fallback: []', 'fallback'],
    [
      'an invalid Pi fallback model',
      'backend: claude\nfallback: { backend: pi, model: "desktop-vllm/" }',
      'invalid Pi model',
    ],
    [
      'a flag-like fallback model',
      'backend: pi\nfallback: { backend: claude, model: "-x" }',
      'invalid Claude model',
    ],
    ['an unknown backend', 'fallback: openai', 'fallback'],
    ['an unknown key', 'fallback: { backend: pi, provider: x }', 'fallback'],
  ])('rejects a fallback with %s', (_case, fields, message) => {
    const r = parseSkillConfig(
      `name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\n${fields}`,
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(message);
  });

  it('leaves fallback absent when omitted', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nbackend: claude',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).not.toHaveProperty('fallback');
  });

  it('parses explicit service-environment grants', () => {
    const r = parseSkillConfig(
      'name: "Garmin"\npromptTemplate: "Run sync"\npermissionProfile: "scheduled"\nenvironment: [GARMIN_EMAIL, GARMIN_PASSWORD]',
      '/skills/garmin.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.environment).toEqual(['GARMIN_EMAIL', 'GARMIN_PASSWORD']);
  });

  it('defaults service-environment grants to empty', () => {
    const r = parseSkillConfig(
      'name: "Test"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"',
      '/skills/test-skill.yaml',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.environment).toEqual([]);
  });

  it('rejects an unknown service-environment grant', () => {
    const r = parseSkillConfig(
      'name: "Unsafe"\npromptTemplate: "Do it"\npermissionProfile: "scheduled"\nenvironment: [TELEGRAM_TOKEN]',
      '/skills/unsafe.yaml',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('environment');
  });

  it('accepts null schedule (on-demand only)', () => {
    const yaml = validYaml({ schedule: null });
    const result = parseSkillConfig(yaml, '/skills/ondemand.yaml');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.schedule).toBeNull();
  });

  it('accepts chat as permissionProfile', () => {
    const yaml = validYaml({ permissionProfile: 'chat' });
    const result = parseSkillConfig(yaml, '/skills/chat-skill.yaml');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.permissionProfile).toBe('chat');
  });

  it('returns error for invalid YAML syntax', () => {
    const result = parseSkillConfig('invalid: yaml: [unclosed', '/skills/broken.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('broken.yaml');
  });

  it('returns error for non-object YAML (scalar)', () => {
    const result = parseSkillConfig('"just a string"', '/skills/scalar.yaml');
    expect(result.ok).toBe(false);
  });

  it('returns error when name is missing', () => {
    const result = parseSkillConfig(
      'promptTemplate: "Do it"\npermissionProfile: "chat"',
      '/skills/noname.yaml',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('name');
  });

  it('returns error when promptTemplate is missing', () => {
    const result = parseSkillConfig(
      'name: "Test"\npermissionProfile: "chat"',
      '/skills/noprompt.yaml',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('promptTemplate');
  });

  it.each(['Today is {{date}}.\n{{personality}}', '{{personality}}'])(
    'rejects a template that still names {{personality}} (%j), saying why',
    (promptTemplate) => {
      // buildPrompt leaves unknown variables verbatim, so accepting it would
      // send the literal placeholder to the agent with nothing to say why.
      const result = parseSkillConfig(
        `name: "Test"\npromptTemplate: ${JSON.stringify(promptTemplate)}\npermissionProfile: "scheduled"`,
        '/skills/stale.yaml',
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('stale.yaml');
        expect(result.error).toContain('remove {{personality}}');
        expect(result.error).toContain('system prompt');
      }
    },
  );

  it('returns error for invalid permissionProfile value', () => {
    const yaml = validYaml({ permissionProfile: 'admin' });
    const result = parseSkillConfig(yaml, '/skills/bad-profile.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('permissionProfile');
  });

  it('returns error for negative validityWindowMinutes', () => {
    const yaml = validYaml({ validityWindowMinutes: -5 });
    const result = parseSkillConfig(yaml, '/skills/neg-window.yaml');
    expect(result.ok).toBe(false);
  });

  it('returns error for zero timeout', () => {
    const yaml = validYaml({ timeout: 0 });
    const result = parseSkillConfig(yaml, '/skills/zero-timeout.yaml');
    expect(result.ok).toBe(false);
  });

  it('returns error when skill id would be empty (no filename)', () => {
    const yaml = validYaml();
    const result = parseSkillConfig(yaml, '.yaml');
    // id derived is '' — should fail makeSkillId
    expect(result.ok).toBe(false);
  });

  it('rejects invalid cron expression "not a cron"', () => {
    const yaml = validYaml({ schedule: 'not a cron' });
    const result = parseSkillConfig(yaml, '/skills/bad-cron.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('cron');
  });

  it('rejects out-of-range cron "60 * * * *"', () => {
    const yaml = validYaml({ schedule: '60 * * * *' });
    const result = parseSkillConfig(yaml, '/skills/bad-cron2.yaml');
    expect(result.ok).toBe(false);
  });

  it('accepts valid cron "0 8 * * *"', () => {
    const yaml = validYaml({ schedule: '0 8 * * *' });
    const result = parseSkillConfig(yaml, '/skills/good-cron.yaml');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.schedule).toBe('0 8 * * *');
  });

  it('defaults dependsOn to null when omitted', () => {
    const yaml = validYaml();
    const result = parseSkillConfig(yaml, '/skills/no-dep.yaml');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.dependsOn).toBeNull();
  });

  it('parses valid dependsOn with null schedule', () => {
    const yaml = validYaml({ schedule: null, dependsOn: 'cortex-prune' });
    const result = parseSkillConfig(yaml, '/skills/librarian.yaml');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.dependsOn).toBe('cortex-prune');
      expect(result.value.schedule).toBeNull();
    }
  });

  it('rejects skill with both schedule and dependsOn', () => {
    const yaml = validYaml({ schedule: '0 8 * * *', dependsOn: 'cortex-prune' });
    const result = parseSkillConfig(yaml, '/skills/both.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('dependsOn');
  });

  it('rejects self-dependency (dependsOn equals own id)', () => {
    const yaml = validYaml({ schedule: null, dependsOn: 'self-ref' });
    const result = parseSkillConfig(yaml, '/skills/self-ref.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('cannot depend on itself');
  });

  it('rejects dependsOn with path separators', () => {
    const yaml = validYaml({ schedule: null, dependsOn: 'bad/path' });
    const result = parseSkillConfig(yaml, '/skills/badpath.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('path separator');
  });

  // ── Script skills (in-process scheduled skills) ───────────────────────

  it('parses a script skill (no backend, model or fallback)', () => {
    const yaml = validYaml({ promptTemplate: undefined, script: 'artex-task-watcher.ts' });
    const result = parseSkillConfig(yaml, '/skills/artex-task-watcher.yaml');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect('script' in result.value).toBe(true);
      if ('script' in result.value) expect(result.value.script).toBe('artex-task-watcher.ts');
      expect(result.value).not.toHaveProperty('promptTemplate');
    }
  });

  it('rejects a skill with both promptTemplate and script', () => {
    const yaml = validYaml({ script: 'job.ts' });
    const result = parseSkillConfig(yaml, '/skills/both.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('exactly one of promptTemplate or script');
  });

  it.each([
    ['a path', 'dir/job.ts'],
    ['a traversal', '../job.ts'],
    ['a non-ts file', 'job.js'],
    ['an empty stem', '.ts'],
    ['a flag-like name', '-job.ts'],
  ])('rejects %s as script', (_case, script) => {
    const yaml = validYaml({ promptTemplate: undefined, script });
    const result = parseSkillConfig(yaml, '/skills/job.yaml');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('script');
  });

  it.each([{ backend: 'pi' }, { backend: 'claude', model: 'sonnet' }, { fallback: 'pi' }])(
    'rejects a script skill with %j',
    (agent) => {
      const yaml = validYaml({ promptTemplate: undefined, script: 'job.ts', ...agent });
      const result = parseSkillConfig(yaml, '/skills/job.yaml');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('in-process');
    },
  );
});

// ─── parseSkillDirectory ──────────────────────────────────────────────────────

describe('web-reader skills', () => {
  const parse = (...lines: string[]) =>
    parseSkillConfig(['name: Reader', ...lines].join('\n'), 'reader.yaml');
  const PROMPT = 'promptTemplate: Read the web';

  it('carries the parsed file grants', () => {
    expect(
      parse(
        PROMPT,
        'permissionProfile: web-reader',
        'files: { write: [~/.cache/reclaw/seen.txt] }',
      ),
    ).toMatchObject({
      ok: true,
      value: {
        permissionProfile: 'web-reader',
        files: [{ path: '.cache/reclaw/seen.txt', kind: 'file', access: 'write' }],
      },
    });
  });

  it('needs no files: such a run can only answer', () => {
    expect(parse(PROMPT, 'permissionProfile: web-reader')).toMatchObject({ value: { files: [] } });
  });

  it.each([
    [
      'a grant that reaches credentials',
      [PROMPT, 'permissionProfile: web-reader', 'files: { read: [~/.ssh/] }'],
      'hidden path',
    ],
    [
      'file grants on a run that is not sandboxed',
      [PROMPT, 'permissionProfile: scheduled', 'files: { read: [~/dev/] }'],
      'only a web-reader',
    ],
    [
      'a script, which would run outside the sandbox',
      ['script: job.ts', 'permissionProfile: web-reader'],
      'in-process',
    ],
  ])('refuses %s', (_, lines, reason) => {
    expect(parse(...lines)).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
  });

  it('allows agy as the backend or as a fallback', () => {
    expect(parse(PROMPT, 'permissionProfile: web-reader', 'backend: agy')).toMatchObject({
      ok: true,
      value: { backend: 'agy' },
    });
    expect(parse(PROMPT, 'permissionProfile: web-reader', 'fallback: [pi, agy]')).toMatchObject({
      ok: true,
    });
  });

  it('takes agy for a skill that is not sandboxed', () => {
    expect(
      parse(PROMPT, 'permissionProfile: scheduled', 'backend: agy', 'fallback: pi'),
    ).toMatchObject({ ok: true, value: { backend: 'agy' } });
  });
});

describe('hostAccess', () => {
  const parse = (...lines: string[]) =>
    parseSkillConfig(['name: Watchdog', ...lines].join('\n'), 'watchdog.yaml');
  const PROMPT = 'promptTemplate: Check the host';

  it.each(['scheduled', 'chat'])('is carried by a %s skill that sets it', (profile) => {
    expect(parse(PROMPT, `permissionProfile: ${profile}`, 'hostAccess: true')).toMatchObject({
      ok: true,
      value: { hostAccess: true },
    });
  });

  it.each([[[]], [['hostAccess: false']]])('is absent unless it is set: %j', (lines) => {
    const skill = parse(PROMPT, 'permissionProfile: scheduled', ...lines);
    expect(skill.ok && !('hostAccess' in skill.value)).toBe(true);
  });

  it.each([
    [
      'a web-reader, which reads what strangers wrote',
      [PROMPT, 'permissionProfile: web-reader', 'hostAccess: true'],
      'stays sandboxed',
    ],
    [
      'a script, which is on the host already',
      ['script: job.ts', 'permissionProfile: scheduled', 'hostAccess: true'],
      'takes no hostAccess',
    ],
    [
      'a value that is not a boolean',
      [PROMPT, 'permissionProfile: scheduled', 'hostAccess: sometimes'],
      'hostAccess',
    ],
  ])('is refused for %s', (_, lines, reason) => {
    expect(parse(...lines)).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
  });
});

describe('hostInputs', () => {
  const parse = (...lines: string[]) =>
    parseSkillConfig(['name: Watchdog', ...lines].join('\n'), 'watchdog.yaml');
  const PROMPT = 'promptTemplate: Check the host';
  const HOST_INPUTS = ['merge-desk-list', 'evolve-digest', 'git-activity'] as const;

  it.each(['scheduled', 'chat'])('is carried by a %s skill that sets it', (profile) => {
    expect(
      parse(
        PROMPT,
        `permissionProfile: ${profile}`,
        'hostInputs: [merge-desk-list, evolve-digest, git-activity]',
      ),
    ).toMatchObject({
      ok: true,
      value: { hostInputs: ['merge-desk-list', 'evolve-digest', 'git-activity'] },
    });
  });

  it('deduplicates host inputs while preserving order', () => {
    expect(
      parse(
        PROMPT,
        'permissionProfile: scheduled',
        'hostInputs: [evolve-digest, git-activity, merge-desk-list, evolve-digest]',
      ),
    ).toMatchObject({
      ok: true,
      value: { hostInputs: ['evolve-digest', 'git-activity', 'merge-desk-list'] },
    });
  });

  it('keeps the first occurrence of each declared input, in order, for any list', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...HOST_INPUTS)), (declared) => {
        const yaml = [
          'name: Watchdog',
          'promptTemplate: Check the host',
          'permissionProfile: scheduled',
          `hostInputs: [${declared.join(', ')}]`,
        ].join('\n');
        const skill = parseSkillConfig(yaml, 'watchdog.yaml');
        const expected = [...new Set(declared)];
        if (expected.length === 0) {
          expect(skill.ok && !('hostInputs' in skill.value)).toBe(true);
        } else {
          expect(skill).toMatchObject({ ok: true, value: { hostInputs: expected } });
        }
      }),
    );
  });

  it.each([[[]], [['hostInputs: []']]])('is absent unless it is set: %j', (lines) => {
    const skill = parse(PROMPT, 'permissionProfile: scheduled', ...lines);
    expect(skill.ok && !('hostInputs' in skill.value)).toBe(true);
  });

  it.each([
    [
      'a web-reader, which reads what strangers wrote',
      [PROMPT, 'permissionProfile: web-reader', 'hostInputs: [merge-desk-list]'],
      'hostInputs: a web-reader skill reads what strangers wrote, and takes no host inputs',
    ],
    [
      'a script, which is on the host already',
      ['script: job.ts', 'permissionProfile: scheduled', 'hostInputs: [merge-desk-list]'],
      'a script skill runs in-process, which is on the host already, and takes no hostInputs',
    ],
    [
      'an unknown host input',
      [PROMPT, 'permissionProfile: scheduled', 'hostInputs: [shell]'],
      'hostInputs',
    ],
  ])('is refused for %s', (_, lines, reason) => {
    expect(parse(...lines)).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
  });
});

describe('parseSkillDirectory', () => {
  const goodFile = {
    path: '/skills/morning-briefing.yaml',
    content: validYaml(),
  };
  const badFile = {
    path: '/skills/broken.yaml',
    content: 'not: valid: yaml: [unclosed',
  };

  it('returns all valid skills when all files parse correctly', () => {
    const second = {
      path: '/skills/hn-digest.yaml',
      content: validYaml({ name: 'HN Digest' }),
    };
    const { valid, errors } = parseSkillDirectory([goodFile, second]);
    expect(valid.length).toBe(2);
    expect(errors.length).toBe(0);
  });

  it('collects errors without crashing (FR-054)', () => {
    const { valid, errors } = parseSkillDirectory([goodFile, badFile]);
    expect(valid.length).toBe(1);
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain('broken.yaml');
  });

  it('returns empty valid and empty errors for empty input', () => {
    const { valid, errors } = parseSkillDirectory([]);
    expect(valid.length).toBe(0);
    expect(errors.length).toBe(0);
  });

  it('returns only errors when all files are malformed', () => {
    const { valid, errors } = parseSkillDirectory([badFile]);
    expect(valid.length).toBe(0);
    expect(errors.length).toBe(1);
  });

  it('valid results have correct SkillConfig shape', () => {
    const { valid } = parseSkillDirectory([goodFile]);
    expect(valid[0]?.id).toBe('morning-briefing');
    expect(valid[0]?.name).toBe('Morning Briefing');
  });
});
