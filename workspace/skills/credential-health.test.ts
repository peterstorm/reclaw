import { describe, expect, it } from 'vitest';
import { formatCredentialHealthOutcome } from './credential-health.js';

const FAILURE = '🔴 credential-health could not run: ';

describe('formatCredentialHealthOutcome', () => {
  it('is silent for ALL_CLEAR', () => {
    expect(
      formatCredentialHealthOutcome({
        ok: true,
        stdout: JSON.stringify({ message: 'ALL_CLEAR', probes: [] }),
      }),
    ).toEqual({ kind: 'silent' });
    expect(formatCredentialHealthOutcome({ ok: true, stdout: '  ALL_CLEAR\n' })).toEqual({
      kind: 'silent',
    });
  });

  it('relays a real message verbatim', () => {
    const message = '🔴 NotebookLM cookies expired\n🟡 Garmin login is stale';
    expect(
      formatCredentialHealthOutcome({
        ok: true,
        stdout: JSON.stringify({ message, probes: [] }),
      }),
    ).toEqual({ kind: 'message', text: message });
  });

  it('uses the last non-empty stderr line when the script exits nonzero', () => {
    const outcome = formatCredentialHealthOutcome({
      ok: false,
      stdout: JSON.stringify({ message: 'ALL_CLEAR' }),
      stderr: 'progress\n\nerror: garmin login failed\n\n',
      error: 'Command failed: bun scripts/credential-health.ts',
    });
    expect(outcome).toEqual({
      kind: 'message',
      text: `${FAILURE}error: garmin login failed`,
    });
  });

  it('falls back to stdout then the error, on one line capped at 300 characters', () => {
    expect(
      formatCredentialHealthOutcome({
        ok: false,
        stdout: 'stdout reason\n',
        stderr: '\n',
        error: 'Command failed',
      }),
    ).toEqual({ kind: 'message', text: `${FAILURE}stdout reason` });
    expect(
      formatCredentialHealthOutcome({
        ok: false,
        stdout: '',
        stderr: ' \n',
        error: 'Command failed',
      }),
    ).toEqual({ kind: 'message', text: `${FAILURE}Command failed` });

    const long = `${'x'.repeat(400)}`;
    const capped = formatCredentialHealthOutcome({
      ok: false,
      stdout: '',
      stderr: `first line\n${long}\n`,
      error: 'Command failed',
    });
    expect(capped.kind).toBe('message');
    if (capped.kind === 'message') {
      expect(capped.text).not.toContain('\n');
      expect(capped.text.length).toBeLessThanOrEqual(FAILURE.length + 300);
    }
  });

  it('reports failure when the output is not JSON, never ALL_CLEAR', () => {
    const outcome = formatCredentialHealthOutcome({
      ok: true,
      stdout: 'not JSON — ALL_CLEAR is not safe here',
    });
    expect(outcome.kind).toBe('message');
    if (outcome.kind === 'message') {
      expect(outcome.text.startsWith(FAILURE)).toBe(true);
      expect(outcome.text).not.toBe('ALL_CLEAR');
    }
  });

  it('reports failure when the JSON has no usable message', () => {
    for (const stdout of [
      JSON.stringify({ report: { kind: 'alert' } }),
      JSON.stringify({ message: '' }),
      JSON.stringify({ message: '   ' }),
      JSON.stringify({ message: 42 }),
    ]) {
      const outcome = formatCredentialHealthOutcome({ ok: true, stdout });
      expect(outcome.kind, stdout).toBe('message');
      if (outcome.kind === 'message') {
        expect(outcome.text.startsWith(FAILURE), stdout).toBe(true);
      }
    }
  });
});
