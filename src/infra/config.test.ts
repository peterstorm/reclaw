import { describe, expect, it } from 'vitest';
import { loadConfig, parseEnvToRaw } from './config.js';

const VALID_ENV = {
  TELEGRAM_TOKEN: 'bot123:ABC',
  AUTHORIZED_USER_IDS: '42',
};

describe('parseEnvToRaw', () => {
  it('maps env vars to raw object', () => {
    const { raw, errors } = parseEnvToRaw({
      ...VALID_ENV,
      REDIS_HOST: 'redis.local',
      REDIS_PORT: '6380',
      SCHEDULED_TIMEOUT_MS: '180000',
    });
    expect(errors).toHaveLength(0);
    expect(raw.telegramToken).toBe('bot123:ABC');
    expect(raw.authorizedUserIds).toEqual([42]);
    expect(raw.redisHost).toBe('redis.local');
    expect(raw.redisPort).toBe(6380);
    expect(raw.scheduledTimeoutMs).toBe(180000);
  });

  it('returns undefined for missing optional numerics', () => {
    const { raw, errors } = parseEnvToRaw(VALID_ENV);
    expect(errors).toHaveLength(0);
    expect(raw.redisPort).toBeUndefined();
  });

  it('collects error for non-integer REDIS_PORT', () => {
    const { raw, errors } = parseEnvToRaw({ ...VALID_ENV, REDIS_PORT: 'abc' });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain('REDIS_PORT');
    expect(raw.redisPort).toBeUndefined();
  });

  it('collects error for float REDIS_PORT', () => {
    const { raw, errors } = parseEnvToRaw({ ...VALID_ENV, REDIS_PORT: '6379.9' });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain('REDIS_PORT');
    expect(raw.redisPort).toBeUndefined();
  });
});

describe('loadConfig', () => {
  it('returns ok with valid env', () => {
    const result = loadConfig(VALID_ENV);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.telegramToken).toBe('bot123:ABC');
      expect(result.value.authorizedUserIds).toEqual([42]);
    }
  });

  it('applies defaults', () => {
    const result = loadConfig(VALID_ENV);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.redisHost).toBe('localhost');
      expect(result.value.redisPort).toBe(6379);
      expect(result.value.workspacePath).toBe('/workspace');
      expect(result.value.skillsDir).toBe('/workspace/skills');
      expect(result.value.personalityPath).toBe('/workspace/personality.md');
      expect(result.value.chatTimeoutMs).toBe(3_600_000);
      expect(result.value.scheduledTimeoutMs).toBe(1_200_000);
    }
  });

  it('returns err when TELEGRAM_TOKEN missing', () => {
    const result = loadConfig({ AUTHORIZED_USER_ID: '42' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('telegramToken');
    }
  });

  it('returns err when AUTHORIZED_USER_IDS missing', () => {
    const result = loadConfig({ TELEGRAM_TOKEN: 'bot123:ABC' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('authorizedUserIds');
    }
  });

  it('returns err when AUTHORIZED_USER_IDS contains non-number', () => {
    const result = loadConfig({ ...VALID_ENV, AUTHORIZED_USER_IDS: 'not-a-number' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('AUTHORIZED_USER_IDS');
    }
  });

  it('returns err when AUTHORIZED_USER_IDS contains zero', () => {
    const result = loadConfig({ ...VALID_ENV, AUTHORIZED_USER_IDS: '0' });
    expect(result.ok).toBe(false);
  });

  it('returns err when AUTHORIZED_USER_IDS contains negative', () => {
    const result = loadConfig({ ...VALID_ENV, AUTHORIZED_USER_IDS: '-5' });
    expect(result.ok).toBe(false);
  });

  it('parses comma-separated AUTHORIZED_USER_IDS', () => {
    const result = loadConfig({ ...VALID_ENV, AUTHORIZED_USER_IDS: '42,99,7' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.authorizedUserIds).toEqual([42, 99, 7]);
    }
  });

  it('returns err when any entry in AUTHORIZED_USER_IDS is invalid', () => {
    const result = loadConfig({ ...VALID_ENV, AUTHORIZED_USER_IDS: '42,bad,7' });
    expect(result.ok).toBe(false);
  });

  it('returns err when REDIS_PORT is not a valid integer', () => {
    const result = loadConfig({ ...VALID_ENV, REDIS_PORT: 'abc' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('REDIS_PORT');
    }
  });

  it('returns err when REDIS_PORT is a float', () => {
    const result = loadConfig({ ...VALID_ENV, REDIS_PORT: '6379.9' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('REDIS_PORT');
    }
  });

  it('returns ok when REDIS_PORT is valid integer', () => {
    const result = loadConfig({ ...VALID_ENV, REDIS_PORT: '6380' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.redisPort).toBe(6380);
    }
  });

  it('returns err when REDIS_PORT is out of range (0)', () => {
    const result = loadConfig({ ...VALID_ENV, REDIS_PORT: '0' });
    expect(result.ok).toBe(false);
  });

  it('returns err when REDIS_PORT is out of range (65536)', () => {
    const result = loadConfig({ ...VALID_ENV, REDIS_PORT: '65536' });
    expect(result.ok).toBe(false);
  });

  it('overrides defaults when env vars provided', () => {
    const result = loadConfig({
      ...VALID_ENV,
      REDIS_HOST: 'myredis',
      REDIS_PORT: '6380',
      WORKSPACE_PATH: '/custom',
      SKILLS_DIR: '/custom/skills',
      PERSONALITY_PATH: '/custom/personality.md',
      CHAT_TIMEOUT_MS: '1800000',
      SCHEDULED_TIMEOUT_MS: '180000',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.redisHost).toBe('myredis');
      expect(result.value.redisPort).toBe(6380);
      expect(result.value.workspacePath).toBe('/custom');
      expect(result.value.skillsDir).toBe('/custom/skills');
      expect(result.value.personalityPath).toBe('/custom/personality.md');
      expect(result.value.chatTimeoutMs).toBe(1800000);
      expect(result.value.scheduledTimeoutMs).toBe(180000);
    }
  });

  it('handles optional fields', () => {
    const result = loadConfig({
      ...VALID_ENV,
      GEMINI_API_KEY: 'gemini-key-abc',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.geminiApiKey).toBe('gemini-key-abc');
    }
  });

  it('optional fields are undefined when not set', () => {
    const result = loadConfig(VALID_ENV);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.geminiApiKey).toBeUndefined();
    }
  });

  it('returns err when TELEGRAM_TOKEN is empty string', () => {
    const result = loadConfig({ ...VALID_ENV, TELEGRAM_TOKEN: '' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('telegramToken');
    }
  });

  it('reads the Gmail OAuth client, treating blank values as unset', () => {
    const base = { TELEGRAM_TOKEN: 'tok', AUTHORIZED_USER_IDS: '1' };
    expect(
      loadConfig({ ...base, GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 'secret' }),
    ).toMatchObject({
      ok: true,
      value: { gmailClient: { clientId: 'id', clientSecret: 'secret' } },
    });
    const blank = loadConfig({ ...base, GMAIL_CLIENT_ID: ' ' });
    expect(blank.ok && blank.value.gmailClient).toBeUndefined();
  });

  it.each(['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET'])('refuses %s without the other', (key) => {
    const config = loadConfig({ TELEGRAM_TOKEN: 'tok', AUTHORIZED_USER_IDS: '1', [key]: 'x' });
    expect(config).toEqual({ ok: false, error: expect.stringContaining('set both or neither') });
  });

  describe('FUGUE_URL and FUGUE_TOKEN', () => {
    const fugueOf = (env: Record<string, string>) => {
      const config = loadConfig({ ...VALID_ENV, ...env });
      return config.ok ? config.value.fugue : config.error;
    };

    it('takes both, without the space around them', () => {
      expect(fugueOf({ FUGUE_URL: 'https://fugue.example', FUGUE_TOKEN: ' fgt_x ' })).toEqual({
        url: 'https://fugue.example',
        token: 'fgt_x',
      });
    });

    it('refuses an unsafe address, and does not repeat the token', () => {
      const refused = fugueOf({ FUGUE_URL: 'http://fugue.example', FUGUE_TOKEN: 'fgt_x' });
      expect(refused).toContain('FUGUE_URL must be https://host');
      expect(refused).not.toContain('fgt_x');
    });

    it('is off without both, and refuses one without the other', () => {
      expect(fugueOf({})).toBeUndefined();
      expect(fugueOf({ FUGUE_URL: 'https://fugue.example' })).toContain('set both or neither');
      expect(fugueOf({ FUGUE_TOKEN: 'fgt_x' })).toContain('set both or neither');
    });
  });

  it('tells of the agents in tmux unless RECLAW_TMUX_NOTICES is off', () => {
    const noticesOf = (env: Record<string, string>) => {
      const config = loadConfig({ ...VALID_ENV, ...env });
      return config.ok ? config.value.tmuxNotices : config.error;
    };
    expect(noticesOf({})).toBe('on');
    expect(noticesOf({ RECLAW_TMUX_NOTICES: ' off ' })).toBe('off');
    expect(noticesOf({ RECLAW_TMUX_NOTICES: 'no' })).toContain('tmuxNotices');
  });

  it('parses NOTEBOOKLM_AUTH_TOKEN', () => {
    const result = loadConfig({ ...VALID_ENV, NOTEBOOKLM_AUTH_TOKEN: 'my-auth-token' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.notebooklmAuthToken).toBe('my-auth-token');
    }
  });

  it('parses NOTEBOOKLM_COOKIES', () => {
    const result = loadConfig({ ...VALID_ENV, NOTEBOOKLM_COOKIES: 'session=abc123' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.notebooklmCookies).toBe('session=abc123');
    }
  });

  it('notebooklmAuthToken and notebooklmCookies are undefined when not set', () => {
    const result = loadConfig(VALID_ENV);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.notebooklmAuthToken).toBeUndefined();
      expect(result.value.notebooklmCookies).toBeUndefined();
    }
  });

  it('parses GOOGLE_EMAIL and GOOGLE_PASSWORD', () => {
    const result = loadConfig({
      ...VALID_ENV,
      GOOGLE_EMAIL: 'bot@gmail.com',
      GOOGLE_PASSWORD: 'secret',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.googleEmail).toBe('bot@gmail.com');
      expect(result.value.googlePassword).toBe('secret');
    }
  });

  it('googleEmail and googlePassword are undefined when not set', () => {
    const result = loadConfig(VALID_ENV);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.googleEmail).toBeUndefined();
      expect(result.value.googlePassword).toBeUndefined();
    }
  });

  it('rejects invalid GOOGLE_EMAIL format', () => {
    const result = loadConfig({ ...VALID_ENV, GOOGLE_EMAIL: 'not-an-email' });
    expect(result.ok).toBe(false);
  });

  it('parses OBSIDIAN_VAULT_PATH', () => {
    const result = loadConfig({ ...VALID_ENV, OBSIDIAN_VAULT_PATH: '/home/user/vault' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.obsidianVaultPath).toBe('/home/user/vault');
    }
  });

  it('obsidianVaultPath is undefined when not set', () => {
    const result = loadConfig(VALID_ENV);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.obsidianVaultPath).toBeUndefined();
    }
  });
  it('parses optional Pi provider and model overrides', () => {
    const result = loadConfig({
      ...VALID_ENV,
      RECLAW_PI_PROVIDER: 'deepseek',
      RECLAW_PI_MODEL: 'deepseek-v4-flash',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.piProvider).toBe('deepseek');
      expect(result.value.piModel).toBe('deepseek-v4-flash');
    }
  });

  it('parses the optional scheduled Pi model, blank meaning unset', () => {
    const set = loadConfig({ ...VALID_ENV, RECLAW_PI_SCHEDULED_MODEL: 'claude-sonnet-5.5:medium' });
    const blank = loadConfig({ ...VALID_ENV, RECLAW_PI_SCHEDULED_MODEL: '  ' });
    expect(set.ok && set.value.piScheduledModel).toBe('claude-sonnet-5.5:medium');
    expect(blank.ok && blank.value.piScheduledModel).toBeUndefined();
  });

  it('leaves Pi provider and model undefined when unset or blank', () => {
    const result = loadConfig({ ...VALID_ENV, RECLAW_PI_PROVIDER: '   ', RECLAW_PI_MODEL: '' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.piProvider).toBeUndefined();
      expect(result.value.piModel).toBeUndefined();
    }
  });
});

describe('AGENT_BACKEND config', () => {
  it('defaults to claude when AGENT_BACKEND is not set', () => {
    const result = loadConfig(VALID_ENV);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.agentBackend).toBe('claude');
    }
  });

  it('accepts "claude" as valid AGENT_BACKEND', () => {
    const result = loadConfig({ ...VALID_ENV, AGENT_BACKEND: 'claude' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.agentBackend).toBe('claude');
    }
  });

  it('accepts "pi" as valid AGENT_BACKEND', () => {
    const result = loadConfig({ ...VALID_ENV, AGENT_BACKEND: 'pi' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.agentBackend).toBe('pi');
    }
  });

  it('rejects invalid AGENT_BACKEND value', () => {
    const result = loadConfig({ ...VALID_ENV, AGENT_BACKEND: 'openai' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('agentBackend');
    }
  });

  it('rejects empty string AGENT_BACKEND (uses default)', () => {
    // Empty string is treated as undefined by zod, falls back to default
    const result = loadConfig({ ...VALID_ENV, AGENT_BACKEND: '' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.agentBackend).toBe('claude');
    }
  });
});

describe('chat fallback config', () => {
  it('is off unless RECLAW_CHAT_FALLBACK_BACKEND names one', () => {
    const result = loadConfig(VALID_ENV);
    expect(result.ok && result.value.chatFallback).toEqual([]);
  });

  it('parses a bare Claude fallback: Claude then uses its CLI default model', () => {
    const result = loadConfig({
      ...VALID_ENV,
      AGENT_BACKEND: 'pi',
      RECLAW_CHAT_FALLBACK_BACKEND: 'claude',
    });
    expect(result.ok && result.value.chatFallback).toEqual([{ backend: 'claude' }]);
  });

  it('parses a Claude fallback with a pinned model', () => {
    const result = loadConfig({
      ...VALID_ENV,
      RECLAW_CHAT_FALLBACK_BACKEND: 'claude',
      RECLAW_CHAT_FALLBACK_MODEL: 'sonnet',
    });
    expect(result.ok && result.value.chatFallback).toEqual([
      { backend: 'claude', model: 'sonnet' },
    ]);
  });

  it('treats blank values as unset', () => {
    const result = loadConfig({
      ...VALID_ENV,
      RECLAW_CHAT_FALLBACK_BACKEND: '  ',
      RECLAW_CHAT_FALLBACK_MODEL: '',
    });
    expect(result.ok && result.value.chatFallback).toEqual([]);
  });

  it('accepts a fallback naming the primary backend: inert, so flipping AGENT_BACKEND never fails boot', () => {
    const result = loadConfig({
      ...VALID_ENV,
      AGENT_BACKEND: 'claude',
      RECLAW_CHAT_FALLBACK_BACKEND: 'claude',
    });
    expect(result.ok && result.value.chatFallback).toEqual([{ backend: 'claude' }]);
  });

  it('parses RECLAW_CHAT_FALLBACK as an ordered list', () => {
    const result = loadConfig({ ...VALID_ENV, RECLAW_CHAT_FALLBACK: 'claude:sonnet, pi' });
    expect(result.ok && result.value.chatFallback).toEqual([
      { backend: 'claude', model: 'sonnet' },
      { backend: 'pi' },
    ]);
  });

  it('parses Pi fallback targets with provider and model pins', () => {
    const result = loadConfig({
      ...VALID_ENV,
      RECLAW_CHAT_FALLBACK:
        'claude:sonnet,pi:github-copilot/claude-sonnet-5.5:medium,pi:desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2:max',
    });
    expect(result.ok && result.value.chatFallback).toEqual([
      { backend: 'claude', model: 'sonnet' },
      { backend: 'pi', provider: 'github-copilot', model: 'claude-sonnet-5.5:medium' },
      {
        backend: 'pi',
        provider: 'desktop-vllm',
        model: 'deepseek-v4.1-flash-1214-duo-tp2:max',
      },
    ]);
  });

  it('parses a Pi model through the older one-target pair', () => {
    const result = loadConfig({
      ...VALID_ENV,
      RECLAW_CHAT_FALLBACK_BACKEND: 'pi',
      RECLAW_CHAT_FALLBACK_MODEL: 'glm',
    });
    expect(result.ok && result.value.chatFallback).toEqual([{ backend: 'pi', model: 'glm' }]);
  });

  it.each([
    [{ RECLAW_CHAT_FALLBACK: 'pi,' }, 'chatFallback.1.backend'],
    [{ RECLAW_CHAT_FALLBACK: 'pi:desktop-vllm/' }, 'invalid Pi model'],
    [{ RECLAW_CHAT_FALLBACK: 'pi:desktop vllm/model' }, 'invalid Pi provider'],
    [{ RECLAW_CHAT_FALLBACK: 'agy:gemini-helium-high' }, 'agy uses RECLAW_AGY_MODEL'],
    [{ RECLAW_CHAT_FALLBACK: 'claude:' }, 'chatFallback.0.model'],
    [{ RECLAW_CHAT_FALLBACK: 'claude:claude-opus-5.5' }, 'hyphens'],
    [{ RECLAW_CHAT_FALLBACK: 'pi,pi' }, 'names pi more than once'],
    [
      {
        RECLAW_CHAT_FALLBACK:
          'pi:desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2,pi:desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2',
      },
      'names pi (desktop-vllm/deepseek-v4.1-flash-1214-duo-tp2) more than once',
    ],
    [{ RECLAW_CHAT_FALLBACK: 'pi', RECLAW_CHAT_FALLBACK_BACKEND: 'claude' }, 'unset those'],
    [{ RECLAW_CHAT_FALLBACK_BACKEND: 'openai' }, 'chatFallback.0.backend'],
    [{ RECLAW_CHAT_FALLBACK_MODEL: 'sonnet' }, 'chatFallback.0.backend'],
    [
      { RECLAW_CHAT_FALLBACK_BACKEND: 'claude', RECLAW_CHAT_FALLBACK_MODEL: '--yolo' },
      'invalid Claude model',
    ],
  ])('refuses to start on %j', (env, message) => {
    const result = loadConfig({ ...VALID_ENV, ...env });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(message);
  });
});

describe('agent containment config', () => {
  it('is off unless RECLAW_AGENT_CONTAINMENT selects it', () => {
    const result = loadConfig(VALID_ENV);
    expect(result.ok && result.value.agentContainment).toEqual({ kind: 'none' });
  });

  it('parses the production systemd-scope setup', () => {
    const result = loadConfig({
      ...VALID_ENV,
      RECLAW_AGENT_CONTAINMENT: 'systemd-scope',
      RECLAW_AGENT_SLICE: 'reclaw-agents.slice',
      RECLAW_AGENT_BINDS_TO: 'reclaw.service',
      RECLAW_AGENT_RUNTIME_MAX_SEC: '14400',
    });
    expect(result.ok && result.value.agentContainment).toEqual({
      kind: 'systemd-scope',
      slice: 'reclaw-agents.slice',
      bindsTo: 'reclaw.service',
      runtimeMaxSec: 14400,
    });
  });

  it('refuses to start on an unknown containment mode instead of running uncontained', () => {
    const result = loadConfig({ ...VALID_ENV, RECLAW_AGENT_CONTAINMENT: 'cgroups' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('agentContainment');
  });

  it('refuses a malformed slice name', () => {
    const result = loadConfig({
      ...VALID_ENV,
      RECLAW_AGENT_CONTAINMENT: 'systemd-scope',
      RECLAW_AGENT_SLICE: 'reclaw agents',
    });
    expect(result.ok).toBe(false);
  });

  it('reports a non-integer lifetime by its env name', () => {
    const result = loadConfig({
      ...VALID_ENV,
      RECLAW_AGENT_CONTAINMENT: 'systemd-scope',
      RECLAW_AGENT_RUNTIME_MAX_SEC: '4h',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('RECLAW_AGENT_RUNTIME_MAX_SEC');
  });
});

describe('agy config', () => {
  it('takes agy as the backend and in the chat fallback', () => {
    const result = loadConfig({
      ...VALID_ENV,
      AGENT_BACKEND: 'agy',
      RECLAW_CHAT_FALLBACK: 'claude:sonnet,agy',
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        agentBackend: 'agy',
        chatFallback: [{ backend: 'claude', model: 'sonnet' }, { backend: 'agy' }],
      },
    });
  });

  it('has no model and no skills by default', () => {
    const result = loadConfig(VALID_ENV);
    expect(result).toMatchObject({ ok: true, value: { agySkills: [] } });
    expect(result.ok && result.value.agyModel).toBeUndefined();
  });

  it('parses the model and the skill directories', () => {
    const result = loadConfig({
      ...VALID_ENV,
      RECLAW_AGY_MODEL: 'gemini-helium-high',
      RECLAW_AGY_SKILLS: '/a/vault:/b/other',
    });
    expect(result).toMatchObject({
      ok: true,
      value: { agyModel: 'gemini-helium-high', agySkills: ['/a/vault', '/b/other'] },
    });
  });

  it.each([
    [{ RECLAW_AGY_MODEL: '--dangerously-skip-permissions' }, 'agyModel'],
    [{ RECLAW_AGY_SKILLS: 'relative/path' }, 'must be absolute'],
  ])('refuses to start on %j', (env, expected) => {
    const result = loadConfig({ ...VALID_ENV, ...env });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(expected);
  });
});

describe('RECLAW_CLAUDE_MODEL', () => {
  it('is unset by default, blank counts as unset', () => {
    const result = loadConfig({ ...VALID_ENV, RECLAW_CLAUDE_MODEL: ' ' });
    expect(result.ok && result.value.claudeModel).toBeUndefined();
  });

  it('parses a Claude model id', () => {
    const result = loadConfig({ ...VALID_ENV, RECLAW_CLAUDE_MODEL: 'claude-opus-5-5' });
    expect(result.ok && result.value.claudeModel).toBe('claude-opus-5-5');
  });

  it('refuses to start on an id the Claude CLI rejects', () => {
    const result = loadConfig({ ...VALID_ENV, RECLAW_CLAUDE_MODEL: 'claude-opus-5.5' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('claudeModel: invalid Claude model');
  });
});
