import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CORTEX_MEMORY_CONTEXT_PATH,
  MAX_MESSAGE_BYTES,
  agyBackend,
  shellWord,
} from './agy-backend.js';
import type { LaunchOptions, LaunchPlan } from './types.js';

const plan = (over: Partial<LaunchOptions> = {}): LaunchPlan =>
  agyBackend.planLaunch({
    prompt: 'hello',
    allowedTools: [],
    runDirectory: '/run-dir',
    configHome: '/home/u/.config',
    context: [],
    skillDirectories: [],
    isolation: 'cli-sandbox',
    cwd: '/workspace',
    gitDirectories: [],
    sessionKind: 'chat',
    cortexAgyHookScript: null,
    ...over,
  });

const AGENT_FILE = '.agents/plugins/reclaw/agents/reclaw.md';
const HELPER_FILE = '.agents/plugins/reclaw/agents/helper.md';
const CORTEX_HOOK = '/home/user/dev/cortex/hooks/scripts/agy-hook.sh';
const agentFile = (launch: LaunchPlan, path = AGENT_FILE): string => launch.files[path] ?? '';

/** The frontmatter as a map: every value the backend writes is JSON or a bare word. */
const frontmatter = (launch: LaunchPlan, path = AGENT_FILE): Record<string, string> =>
  Object.fromEntries(
    (agentFile(launch, path).split('---\n')[1] ?? '')
      .trim()
      .split('\n')
      .map((line) => {
        const colon = line.indexOf(': ');
        return [line.slice(0, colon), line.slice(colon + 2)];
      }),
  );

const settings = (launch: LaunchPlan) => JSON.parse(launch.files['settings.json'] ?? '');
const message = (launch: LaunchPlan) => JSON.parse(launch.stdin);
const valueAfter = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1];

describe('agyBackend.planLaunch', () => {
  it('starts a contained headless run that takes its prompt from stdin', () => {
    const { argv } = plan();
    expect(argv.slice(0, 2)).toEqual(['agy', '-p=']);
    // Without it the commands would run in a shared server, outside the run's scope.
    expect(argv).toContain('--no-server');
    expect(valueAfter(argv, '--input-format')).toBe('stream-json');
    expect(valueAfter(argv, '--output-format')).toBe('stream-json');
    expect(valueAfter(argv, '--add-dir')).toBe('/run-dir');
    expect(valueAfter(argv, '--settings')).toBe('/run-dir/settings.json');
    expect(argv).not.toContain('--model');
    expect(argv).not.toContain('--conversation');
  });

  it('passes the model and the conversation to resume', () => {
    const { argv } = plan({
      modelSelection: { model: 'gemini-helium-high' },
      resumeSessionId: 'c-1',
    });
    expect(valueAfter(argv, '--model')).toBe('gemini-helium-high');
    expect(valueAfter(argv, '--conversation')).toBe('c-1');
  });

  it('never puts the prompt or the system prompt in argv', () => {
    const launch = plan({ prompt: 'SECRET-PROMPT', appendSystemPrompt: 'SECRET-PERSONA' });
    expect(launch.argv.join(' ')).not.toContain('SECRET');
    expect(agentFile(launch)).toContain('SECRET-PERSONA');
  });

  it('sends any short prompt unchanged, as one line', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (prompt) => {
        const launch = plan({ prompt });
        expect(launch.stdin.trimEnd().split('\n')).toHaveLength(1);
        expect(message(launch)).toEqual({ event: 'user', message: { content: prompt } });
      }),
    );
  });

  it('puts a prompt agy would cut off in a file, and lets the run read only that', () => {
    // Bytes count, not characters: ø is two.
    const prompt = 'ø'.repeat(MAX_MESSAGE_BYTES / 2 + 1);
    const launch = plan({ prompt });
    expect(launch.files['prompt.md']).toBe(prompt);
    expect(message(launch).message.content).toContain('/run-dir/prompt.md');
    expect(frontmatter(launch).tools).toBe('["read_file"]');
    expect(settings(launch)).toMatchObject({
      allowNonWorkspaceAccess: false,
      permissions: { allow: ['read_file(/run-dir/prompt.md)'] },
    });
    expect(plan({ prompt: 'ø'.repeat(MAX_MESSAGE_BYTES / 2) }).files['prompt.md']).toBeUndefined();
  });

  it("translates reclaw's tools to agy's", () => {
    const launch = plan({
      allowedTools: ['Read', 'Glob', 'Write', 'Edit', 'Bash', 'WebSearch(*)', 'Task', 'subagent'],
    });
    expect(JSON.parse(frontmatter(launch).tools ?? '')).toEqual([
      'read_file',
      'write_file',
      'edit_file',
      'run_command',
      'search_web',
      'invoke_subagent',
    ]);
  });

  it('grants nothing for a run without tools', () => {
    const launch = plan();
    expect(frontmatter(launch)).toMatchObject({ tools: '[]', commandExecutionPolicy: 'off' });
    expect(settings(launch).permissions.allow).toEqual([]);
    expect(agentFile(launch)).not.toContain('# Commands');
  });

  it('refuses a narrower selector instead of widening it to the whole tool', () => {
    expect(frontmatter(plan({ allowedTools: ['Bash(git:*)'] })).tools).toBe('[]');
  });

  const tool = fc.oneof(
    fc.constantFrom(
      'Bash',
      'Bash(*)',
      'Bash(git:*)',
      'Read',
      'Write',
      'Skill',
      'recall',
      'WebSearch',
      'WebSearch(*)',
      'WebFetch',
      'WebFetch(*)',
    ),
    fc.string(),
  );

  it('keeps the command sandbox on, and never lets a rule take a command out of it', () => {
    fc.assert(
      fc.property(fc.array(tool), (allowedTools) => {
        const launch = plan({ allowedTools });
        const { enableTerminalSandbox, agentMode, toolPermission, permissions } = settings(launch);
        const { commandExecutionPolicy } = frontmatter(launch);
        expect(enableTerminalSandbox).toBe(true);
        // Absent, it is auto mode, where another model may approve leaving the sandbox.
        expect(agentMode).toBe('');
        expect(toolPermission).toBe(
          commandExecutionPolicy === 'sandbox' ? 'proceed-in-sandbox' : 'request-review',
        );
        expect(permissions.allow.filter((rule: string) => rule.startsWith('command'))).toEqual([]);
        expect(['sandbox', 'off']).toContain(commandExecutionPolicy);
      }),
    );
  });

  it.each([
    [[], [], false],
    [['Read'], ['read_file(*)'], true],
    [['Glob'], ['read_file(*)'], true],
    [['Write'], ['write_file(*)', 'write_file(/workspace)'], true],
    [['Edit'], ['write_file(*)', 'write_file(/workspace)'], false],
    // Without the store, a sandbox on NixOS has no loader and starts no program.
    [['Bash'], ['read_file(/nix/store)'], false],
    [['WebFetch'], ['read_url(*)'], false],
    [
      ['Read', 'Write', 'Bash', 'WebSearch(*)'],
      [
        'read_file(*)',
        'read_file(/nix/store)',
        'read_file(/home/u/.config/gh)',
        'write_file(*)',
        'write_file(/workspace)',
        'read_url(*)',
      ],
      true,
    ],
  ] as const)('opens exactly what %j needs', (allowedTools, allow, allowNonWorkspaceAccess) => {
    expect(settings(plan({ allowedTools }))).toMatchObject({
      allowNonWorkspaceAccess,
      permissions: { allow, deny: [] },
    });
  });

  it('leaves the sandbox only in a run with host access and commands, in every setting at once', () => {
    fc.assert(
      fc.property(fc.array(tool), (allowedTools) => {
        const sandboxed = plan({ allowedTools });
        const launch = plan({ allowedTools, isolation: 'host' });
        if (!frontmatter(sandboxed).tools?.includes('"run_command"')) {
          expect(launch).toEqual(sandboxed);
          return;
        }
        expect(frontmatter(launch).commandExecutionPolicy).toBe('off');
        expect(settings(launch)).toMatchObject({
          // Not auto mode, where another model decides, and no blanket approval of other tools.
          agentMode: '',
          toolPermission: 'request-review',
          enableTerminalSandbox: false,
        });
        const allow = (from: LaunchPlan): string[] => settings(from).permissions.allow;
        expect(allow(launch)).toContain('command(*)');
        // Nothing else is opened.
        expect(allow(launch).filter((rule) => !allow(sandboxed).includes(rule))).toEqual([
          'command(*)',
        ]);
      }),
    );
  });

  it("turns agy's own command sandbox off inside Reclaw's outer sandbox", () => {
    const bash = (allowedTools: readonly string[]) =>
      allowedTools.some((name) => name === 'Bash' || name === 'Bash(*)');
    fc.assert(
      fc.property(fc.array(tool), (allowedTools) => {
        const launch = plan({ allowedTools, isolation: 'outer-sandbox' });
        const { enableTerminalSandbox, agentMode, toolPermission, permissions } = settings(launch);
        expect(frontmatter(launch).commandExecutionPolicy).toBe('off');
        expect(enableTerminalSandbox).toBe(false);
        expect(agentMode).toBe('');
        expect(toolPermission).toBe('request-review');
        expect(permissions.allow.includes('command(*)')).toBe(bash(allowedTools));
        expect(permissions.allow).not.toContain('read_file(/nix/store)');
        expect(permissions.allow).not.toContain('read_file(/home/u/.config/gh)');
      }),
    );
  });

  it('tells an outer-sandboxed run how to fetch URLs and what the outer sandbox blocks', () => {
    const allowedTools = ['Read', 'Bash', 'WebFetch', 'Task'];
    const launch = plan({ allowedTools, isolation: 'outer-sandbox' });
    for (const path of [AGENT_FILE, HELPER_FILE]) {
      const file = agentFile(launch, path);
      expect(file).toContain("Your commands run in Reclaw's outer sandbox");
      expect(file).toContain('Use `curl` for WebFetch');
      expect(file).toContain('private or local-network addresses, or non-web ports');
      expect(file).not.toContain('any address given as an IP');
      expect(file).not.toContain('your commands run on the host');
      expect(file).not.toContain('Once the user replies to you, they run in a sandbox');
    }
  });

  it('suppresses host skills, hooks and memory while sandboxed', () => {
    const launch = plan({
      isolation: 'outer-sandbox',
      allowedTools: ['Read', 'Skill', 'recall', 'Task'],
      skillDirectories: ['/skills/vault'],
      cortexAgyHookScript: CORTEX_HOOK,
      context: [
        { path: 'CLAUDE.md', text: 'HOST CLAUDE RULES' },
        { path: CORTEX_MEMORY_CONTEXT_PATH, text: 'HOST MEMORY SURFACE' },
      ],
    });
    for (const path of [AGENT_FILE, HELPER_FILE]) {
      expect(frontmatter(launch, path).skills).toBeUndefined();
      expect(frontmatter(launch, path).excludeDefaultComponents).toBe('true');
      expect(frontmatter(launch, path).hooks).toBeUndefined();
    }
    expect(launch.files['.agents/plugins/reclaw/hooks.json']).toBeUndefined();
    for (const path of [AGENT_FILE, HELPER_FILE]) {
      expect(agentFile(launch, path)).not.toContain('HOST CLAUDE RULES');
      expect(agentFile(launch, path)).not.toContain('HOST MEMORY SURFACE');
      expect(agentFile(launch, path)).not.toContain(CORTEX_HOOK);
    }
  });

  it('tells a run on the host, and its helper, that a reply will be in the sandbox', () => {
    const launch = plan({ allowedTools: ['Bash', 'Task'], isolation: 'host' });
    for (const path of [AGENT_FILE, HELPER_FILE]) {
      expect(agentFile(launch, path)).toContain('your commands run on the host');
      expect(agentFile(launch, path)).toContain(
        'Once the user replies to you, they run in a sandbox',
      );
      expect(agentFile(launch, path)).toContain('is logged in as the user');
      expect(agentFile(launch, path)).toContain(
        "git -c credential.helper='!gh auth git-credential' push",
      );
      expect(agentFile(launch, path)).not.toContain('cannot push');
      expect(agentFile(launch, path)).toContain('is not known to be down');
      expect(frontmatter(launch, path)).toMatchObject({ commandExecutionPolicy: 'off' });
    }
  });

  it("lets nothing of the user's own agy setup join in", () => {
    const launch = plan({ allowedTools: ['Read', 'Skill', 'Task'], skillDirectories: ['/s'] });
    for (const path of [AGENT_FILE, HELPER_FILE]) {
      expect(frontmatter(launch, path)).toMatchObject({
        inheritCustomizations: 'false',
        inheritMcp: 'false',
      });
    }
  });

  it('gives a run that may delegate a helper with the same tools and limits, less delegation', () => {
    const launch = plan({ allowedTools: ['Read', 'Bash', 'Task'], appendSystemPrompt: 'Persona.' });
    expect(frontmatter(launch).agents).toBe('["helper"]');
    expect(frontmatter(launch, HELPER_FILE)).toMatchObject({
      name: 'helper',
      tools: '["read_file","run_command"]',
      commandExecutionPolicy: 'sandbox',
      mainAgent: 'false',
      subagent: 'true',
    });
    expect(frontmatter(launch, HELPER_FILE).agents).toBeUndefined();
    expect(agentFile(launch, HELPER_FILE)).toContain('Persona.');
  });

  it('has no helper when the run may not delegate', () => {
    const launch = plan({ allowedTools: ['Read', 'Bash'] });
    expect(launch.files[HELPER_FILE]).toBeUndefined();
    expect(frontmatter(launch).agents).toBeUndefined();
  });

  it('tells a chat run with commands that gh can push and open pull requests', () => {
    const file = agentFile(plan({ allowedTools: ['Bash', 'WebSearch'] }));
    expect(file).toContain('is logged in as the user');
    expect(file).toContain("git -c credential.helper='!gh auth git-credential' push");
    expect(file).toContain('gh pr create');
    expect(file).not.toContain('cannot push');
  });

  it('tells a chat run without the web that it cannot push, and still states the sandbox reach', () => {
    const file = agentFile(plan({ allowedTools: ['Bash'] }));
    expect(file).toContain('cannot push');
    expect(file).toContain(
      "They reach the web (read a URL with `curl`) and the user's files, but not sudo, systemd, Docker, ~/.config except the grants this run names, anything listening on this machine, or any address given as an IP. A service you cannot reach from here is not known to be down: say that you cannot check it.",
    );
    expect(file).not.toContain("git -c credential.helper='!gh auth git-credential' push");
    expect(file).not.toContain('Once the user replies to you, they run as a chat turn');
  });

  it.each([
    ['without web', ['Bash']],
    ['with web', ['Bash', 'WebSearch']],
  ])(
    'tells a scheduled sandboxed run (%s) it cannot push now, but its reply can',
    (_, allowedTools) => {
      const launch = plan({ allowedTools, sessionKind: 'scheduled' });
      const file = agentFile(launch, '.agents/plugins/reclaw-scheduled/agents/reclaw-scheduled.md');
      expect(file).toContain('cannot push');
      expect(file).toContain('Once the user replies to you, they run as a chat turn');
      expect(file).toContain("git -c credential.helper='!gh auth git-credential' push");
      expect(file).not.toContain('is logged in as the user');
    },
  );

  it.each([['WebSearch'], ['WebFetch'], ['WebFetch(*)']])(
    'mounts the GitHub CLI config read-only for a chat run with commands and %s',
    (webTool) => {
      const allow = settings(plan({ allowedTools: ['Bash', webTool] })).permissions.allow;
      expect(allow).toContain('read_file(/home/u/.config/gh)');
    },
  );

  it('mounts the GitHub config from the configured config root', () => {
    const allow = settings(
      plan({ allowedTools: ['Bash', 'WebFetch'], configHome: '/custom/config' }),
    ).permissions.allow;
    expect(allow).toContain('read_file(/custom/config/gh)');
  });

  it('keeps the GitHub login out of runs that cannot use it', () => {
    const launches = [
      plan({ allowedTools: ['Bash'], sessionKind: 'scheduled' }),
      plan({ allowedTools: ['Bash', 'WebSearch'], sessionKind: 'scheduled' }),
      plan({ allowedTools: ['Bash', 'WebSearch'], isolation: 'outer-sandbox' }),
      plan({ allowedTools: ['Bash', 'WebSearch'], isolation: 'host' }),
      plan({ allowedTools: ['Bash'] }),
      plan({ allowedTools: ['Read', 'WebSearch'] }),
    ];
    for (const launch of launches) {
      expect(settings(launch).permissions.allow).not.toContain('read_file(/home/u/.config/gh)');
    }
  });

  it('names only tools agy knows, whatever it is asked for', () => {
    // An unknown name ends the run before it starts.
    const known = ['read_file', 'edit_file', 'write_file', 'run_command', 'search_web'];
    fc.assert(
      fc.property(fc.array(fc.string()), (names) => {
        const tools: string[] = JSON.parse(
          frontmatter(plan({ allowedTools: ['TodoWrite', 'toString', ...names] })).tools ?? '',
        );
        expect(tools.filter((tool) => ![...known, 'invoke_subagent'].includes(tool))).toEqual([]);
      }),
    );
  });

  it('opens the web only to a run that may use it', () => {
    const allow = (allowedTools: string[]) => settings(plan({ allowedTools })).permissions.allow;
    expect(allow(['Bash'])).not.toContain('read_url(*)');
    expect(allow(['WebFetch'])).toContain('read_url(*)');
    expect(allow(['WebSearch(*)'])).toContain('read_url(*)');
  });

  it('names the configured skills when the run may use skills', () => {
    const skillDirectories = ['/skills/vault', '/skills/it: "quoted"'];
    const without = frontmatter(plan({ skillDirectories, allowedTools: ['Read'] }));
    expect(without.skills).toBeUndefined();
    expect(without.excludeDefaultComponents).toBe('true');
    const withSkills = frontmatter(plan({ skillDirectories, allowedTools: ['Skill'] }));
    expect(JSON.parse(withSkills.skills ?? '')).toEqual(skillDirectories);
    // agy announces skills only through its default components.
    expect(withSkills.excludeDefaultComponents).toBeUndefined();
  });

  it('gives the agent the context files agy does not read itself', () => {
    const file = agentFile(plan({ context: [{ path: 'CLAUDE.md', text: 'Be brief.\n' }] }));
    expect(file).toContain('# From CLAUDE.md\n\nBe brief.');
  });

  it('reads cortex memory as a context file so the no-hook fallback still works', () => {
    expect(agyBackend.contextFiles).toEqual(['CLAUDE.md', CORTEX_MEMORY_CONTEXT_PATH]);
  });

  it('opens the workspace and its git directories for writing, never the run directory', () => {
    const launch = plan({
      allowedTools: ['Write'],
      cwd: '/home/u/repo/sub',
      gitDirectories: [
        '/home/u/repo/.git',
        '/home/u/repo/.git',
        '',
        '/home/u/repo/.git/worktrees/x',
      ],
      runDirectory: '/run-dir',
    });
    expect(settings(launch).permissions.allow).toEqual([
      'write_file(*)',
      'write_file(/home/u/repo/sub)',
      'write_file(/home/u/repo/.git)',
      'write_file(/home/u/repo/.git/worktrees/x)',
    ]);
  });

  it('emits no write_file rule when the run cannot write or edit files', () => {
    for (const allowedTools of [[], ['Read'], ['Bash']]) {
      const launch = plan({
        allowedTools,
        cwd: '/workspace',
        gitDirectories: ['/workspace/.git'],
      });
      expect(
        settings(launch).permissions.allow.filter((rule: string) => rule.startsWith('write_file(')),
      ).toEqual([]);
    }
  });

  it('emits one write_file rule per unique non-empty workspace path', () => {
    const anyPath = fc.oneof(
      fc.constant(''),
      fc.string({ maxLength: 12 }).map((part) => `/workspace/${part}`),
    );
    fc.assert(
      fc.property(
        fc.constantFrom('Write', 'Edit'),
        anyPath,
        fc.array(anyPath, { maxLength: 6 }),
        (allowedTools, workspaceCwd, gitDirectories) => {
          const launch = plan({
            allowedTools: [allowedTools],
            cwd: workspaceCwd,
            gitDirectories: [...gitDirectories, workspaceCwd],
          });
          const writeRules = settings(launch).permissions.allow.filter((rule: string) =>
            rule.startsWith('write_file('),
          );
          const expectedPaths = [
            ...new Set([workspaceCwd, ...gitDirectories].filter((path) => path !== '')),
          ];
          expect(writeRules).toEqual([
            'write_file(*)',
            ...expectedPaths.map((path) => `write_file(${path})`),
          ]);
          expect(writeRules).not.toContain('write_file(/run-dir)');
          expect(new Set(writeRules).size).toBe(writeRules.length);
        },
      ),
    );
  });

  it('runs chats under the reclaw agent', () => {
    const launch = plan();
    expect(valueAfter(launch.argv, '--agent')).toBe('reclaw');
    expect(JSON.parse(launch.files['.agents/plugins/reclaw/plugin.json'] ?? '')).toEqual({
      name: 'reclaw',
    });
    expect(frontmatter(launch).name).toBe('reclaw');
    expect(Object.keys(launch.files).filter((path) => path.includes('reclaw-scheduled'))).toEqual(
      [],
    );
  });

  it('runs scheduled jobs under the reclaw-scheduled agent', () => {
    const launch = plan({ sessionKind: 'scheduled', allowedTools: ['Read', 'Task'] });
    expect(valueAfter(launch.argv, '--agent')).toBe('reclaw-scheduled');
    expect(JSON.parse(launch.files['.agents/plugins/reclaw-scheduled/plugin.json'] ?? '')).toEqual({
      name: 'reclaw-scheduled',
    });
    const main = '.agents/plugins/reclaw-scheduled/agents/reclaw-scheduled.md';
    const helper = '.agents/plugins/reclaw-scheduled/agents/helper.md';
    expect(frontmatter(launch, main)).toMatchObject({
      name: 'reclaw-scheduled',
      mainAgent: 'true',
    });
    expect(frontmatter(launch, helper).name).toBe('helper');
    expect(
      Object.keys(launch.files).filter((path) => path.startsWith('.agents/plugins/reclaw/')),
    ).toEqual([]);
  });

  it('names the agent, plugin, agent file and --agent flag after the session kind', () => {
    fc.assert(
      fc.property(fc.constantFrom<'chat' | 'scheduled'>('chat', 'scheduled'), (sessionKind) => {
        const launch = plan({ sessionKind, allowedTools: ['Task'] });
        const expected = sessionKind === 'scheduled' ? 'reclaw-scheduled' : 'reclaw';
        expect(valueAfter(launch.argv, '--agent')).toBe(expected);
        expect(JSON.parse(launch.files[`.agents/plugins/${expected}/plugin.json`] ?? '')).toEqual({
          name: expected,
        });
        const main = `.agents/plugins/${expected}/agents/${expected}.md`;
        expect(launch.files[main]).toBeDefined();
        expect(frontmatter(launch, main).name).toBe(expected);
        expect(launch.files[`.agents/plugins/${expected}/agents/helper.md`]).toBeDefined();
      }),
    );
  });

  it('wires cortex PreInvocation as a per-turn hook when recall is granted and the hook exists', () => {
    const launch = plan({
      allowedTools: ['Read', 'recall'],
      cortexAgyHookScript: CORTEX_HOOK,
    });
    expect(JSON.parse(launch.files['.agents/plugins/reclaw/hooks.json'] ?? '')).toEqual({
      cortex: {
        PreInvocation: [
          {
            type: 'command',
            command: `bash ${CORTEX_HOOK} pre-invocation`,
            timeout: 35,
          },
        ],
      },
    });
    expect(frontmatter(launch).hooks).toBe(
      JSON.stringify(['/run-dir/.agents/plugins/reclaw/hooks.json']),
    );
  });

  it('quotes the hook path in the generated command', () => {
    const launch = plan({
      allowedTools: ['recall'],
      cortexAgyHookScript: "/home/u/my 'hooks'/agy-hook.sh",
    });
    const hooks = JSON.parse(launch.files['.agents/plugins/reclaw/hooks.json'] ?? '');
    expect(hooks.cortex.PreInvocation[0].command).toBe(
      `bash '/home/u/my '\\''hooks'\\''/agy-hook.sh' pre-invocation`,
    );
  });

  it('wires the hook into the scheduled agent plugin when the run is scheduled', () => {
    const launch = plan({
      sessionKind: 'scheduled',
      allowedTools: ['recall'],
      cortexAgyHookScript: CORTEX_HOOK,
    });
    expect(launch.files['.agents/plugins/reclaw-scheduled/hooks.json']).toBeDefined();
    expect(
      frontmatter(launch, '.agents/plugins/reclaw-scheduled/agents/reclaw-scheduled.md').hooks,
    ).toBe(JSON.stringify(['/run-dir/.agents/plugins/reclaw-scheduled/hooks.json']));
  });

  it('emits no hook when recall is not granted or the hook script is unavailable', () => {
    const withoutRecall = plan({ allowedTools: ['Read'], cortexAgyHookScript: CORTEX_HOOK });
    expect(withoutRecall.files['.agents/plugins/reclaw/hooks.json']).toBeUndefined();
    expect(frontmatter(withoutRecall).hooks).toBeUndefined();

    const withoutScript = plan({ allowedTools: ['Read', 'recall'], cortexAgyHookScript: null });
    expect(withoutScript.files['.agents/plugins/reclaw/hooks.json']).toBeUndefined();
    expect(frontmatter(withoutScript).hooks).toBeUndefined();
  });

  it('gives the hook only to the main agent, never its helper', () => {
    const launch = plan({
      allowedTools: ['Read', 'recall', 'Task'],
      cortexAgyHookScript: CORTEX_HOOK,
    });
    expect(frontmatter(launch).hooks).toBeDefined();
    expect(frontmatter(launch, HELPER_FILE).hooks).toBeUndefined();
  });

  it.each([
    ['hook active', ['Read', 'recall', 'Task'], CORTEX_HOOK, false, true],
    ['recall granted without hook', ['Read', 'recall'], null, true, false],
    ['recall not granted with a hook', ['Read'], CORTEX_HOOK, false, false],
    ['recall not granted without a hook', ['Read'], null, false, false],
  ] as const)(
    'includes cortex memory only as fallback (%s)',
    (_, allowedTools, cortexAgyHookScript, memoryInPrompt, hasHook) => {
      const launch = plan({
        allowedTools: [...allowedTools],
        context: [
          { path: 'CLAUDE.md', text: 'Workspace rules.' },
          { path: CORTEX_MEMORY_CONTEXT_PATH, text: 'RECALLED MEMORY SURFACE' },
        ],
        cortexAgyHookScript,
      });
      const main = agentFile(launch);
      expect(main).toContain('Workspace rules.');
      expect(main.includes('RECALLED MEMORY SURFACE')).toBe(memoryInPrompt);
      expect(frontmatter(launch).hooks !== undefined).toBe(hasHook);
      if (hasHook) {
        expect(launch.files[HELPER_FILE]).toBeDefined();
        expect(agentFile(launch, HELPER_FILE)).not.toContain('RECALLED MEMORY SURFACE');
      }
    },
  );
});

describe('shellWord', () => {
  it('leaves safe paths bare', () => {
    expect(shellWord('/nix/store/abc-cortex/hooks/scripts/agy-hook.sh')).toBe(
      '/nix/store/abc-cortex/hooks/scripts/agy-hook.sh',
    );
    expect(shellWord('/home/u/.config/cortex/hook.sh')).toBe('/home/u/.config/cortex/hook.sh');
  });

  it('quotes paths with spaces and shell metacharacters', () => {
    expect(shellWord('/home/u/my hooks/agy-hook.sh')).toBe("'/home/u/my hooks/agy-hook.sh'");
    expect(shellWord('$(rm -rf /)')).toBe("'$(rm -rf /)'");
  });

  it('escapes single quotes inside the quoted word', () => {
    expect(shellWord("/tmp/it's a hook.sh")).toBe("'/tmp/it'\\''s a hook.sh'");
  });

  it('is the identity on words made only of safe characters, and quotes everything else', () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        const word = shellWord(value);
        if (/^[A-Za-z0-9_/.@%+=:,-]+$/.test(value)) {
          expect(word).toBe(value);
          return;
        }
        expect(word.startsWith("'")).toBe(true);
        expect(word.endsWith("'")).toBe(true);
        expect(word.slice(1, -1).replaceAll("'\\''", "'")).toBe(value);
      }),
    );
  });
});

describe('agyBackend.cleanEnv', () => {
  it('makes a run outside an SSH session find the login', () => {
    expect(agyBackend.cleanEnv({ HOME: '/h' })).toEqual({
      HOME: '/h',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    });
  });
});

// ─── Output ───────────────────────────────────────────────────────────────────

const ID = '805dda5d-ddf1-4847-9d01-4b258f460da5';
const line = (event: string, body: object) => JSON.stringify({ event, [event]: body });
const init = JSON.stringify({ event: 'init', conversation_id: ID, init: { model: 'm' } });
const step = (step_index: number, step_type: string, state: string, more: object = {}) =>
  line('step_update', { conversation_id: ID, step_index, step_type, state, ...more });
const says = (index: number, text_delta: string, state = 'ACTIVE') =>
  step(index, 'agent_response', state, { text_delta });
const result = (over: object = {}) =>
  line('result', { conversation_id: ID, status: 'SUCCESS', response: '', ...over });
const parse = (...lines: string[]) => agyBackend.parseResult(lines.join('\n'));

describe('agyBackend.parseResult', () => {
  it('returns the last message of a recorded tool run, without the narration', () => {
    const parsed = parse(
      init,
      step(0, 'user_input', 'DONE'),
      step(1, 'agent_response', 'ERROR'),
      step(2, 'error_message', 'DONE'),
      says(3, 'Let me check.'),
      says(3, '\n', 'DONE'),
      step(4, 'tool', 'ACTIVE', { tool_name: 'run_command' }),
      step(4, 'tool', 'DONE', { tool_name: 'run_command' }),
      says(5, 'It is '),
      says(5, 'fine.\n', 'DONE'),
      result({ response: 'Let me check.\nIt is fine.\n' }),
    );
    expect(parsed).toEqual({
      text: 'It is fine.',
      sessionId: ID,
      failure: null,
      refusedActions: [],
    });
  });

  it('returns exactly the last message, however it is cut into deltas', () => {
    const deltas = fc.array(fc.string({ minLength: 1 }), { minLength: 1, maxLength: 5 });
    fc.assert(
      fc.property(fc.array(deltas, { minLength: 1, maxLength: 5 }), (messages) => {
        const lines = messages.flatMap((parts, i) => [
          step(2 * i, 'tool', 'DONE'),
          ...parts.map((part) => says(2 * i + 1, part)),
        ]);
        const last = messages.at(-1)?.join('').trim() || null;
        expect(parse(init, ...lines, result()).text).toBe(last);
      }),
    );
  });

  it('keeps the answer when an earlier background command reports late', () => {
    const parsed = parse(
      init,
      step(1, 'tool', 'ACTIVE'),
      says(2, 'Done.'),
      step(1, 'tool', 'DONE'),
    );
    expect(parsed.text).toBe('Done.');
  });

  it('drops a message whose attempt failed', () => {
    expect(parse(init, says(1, 'half an'), step(1, 'agent_response', 'ERROR')).text).toBeNull();
  });

  it('fails a run that a refused tool ended, as one another backend can serve', () => {
    const parsed = parse(
      init,
      step(1, 'agent_response', 'DONE'),
      step(2, 'tool', 'ERROR'),
      result({ denied_actions: [{ action: 'command', display_name: 'Bash' }] }),
    );
    expect(parsed.text).toBeNull();
    expect(parsed.failure).toEqual({
      kind: 'configuration',
      detail: 'agy was refused a permission it needed: command',
    });
  });

  it('fails a run that ended at a tool call, narration or not', () => {
    const parsed = parse(init, says(1, 'Let me check.'), step(2, 'tool', 'DONE'), result());
    expect(parsed).toMatchObject({ text: null, failure: { kind: 'protocol' } });
  });

  it('fails a run whose output was cut off before the result', () => {
    expect(parse(init, says(1, 'The first half')).failure).toMatchObject({ kind: 'protocol' });
    expect(parse('').failure).toMatchObject({ kind: 'protocol' });
  });

  it('does not fail a run that answered despite a refused tool', () => {
    const parsed = parse(
      init,
      says(3, 'I could not run it.'),
      result({ denied_actions: [{ action: 'command' }] }),
    );
    expect(parsed).toMatchObject({
      text: 'I could not run it.',
      failure: null,
      refusedActions: ['command'],
    });
  });

  it("reports agy's own error, and no session when it never had one", () => {
    const parsed = parse(
      result({ conversation_id: '', status: 'ERROR', error: 'invalid model selection' }),
    );
    expect(parsed).toEqual({
      text: null,
      sessionId: null,
      errorMessage: 'invalid model selection',
    });
  });

  it('reports a failed status that comes without words', () => {
    expect(parse(result({ status: 'CANCELED' })).errorMessage).toContain('CANCELED');
  });

  it('never throws, whatever is on stdout', () => {
    const noise = fc.oneof(
      fc.string(),
      fc.json(),
      fc.json().map((v) => `{"event":${v}}`),
    );
    fc.assert(
      fc.property(fc.array(noise), (lines) => {
        expect(() => parse(...lines)).not.toThrow();
        for (const each of lines) {
          expect(() => agyBackend.extractStreamDelta(each)).not.toThrow();
          expect(() => agyBackend.extractSessionId(each)).not.toThrow();
        }
      }),
    );
  });
});

describe('agyBackend streaming', () => {
  it('streams text, and starts a new block at a tool call', () => {
    expect(agyBackend.extractStreamDelta(says(3, 'Hi'))).toEqual({ type: 'text', text: 'Hi' });
    expect(agyBackend.extractStreamDelta(step(4, 'tool', 'ACTIVE'))).toEqual({
      type: 'block_start',
      blockType: 'text',
    });
    expect(agyBackend.extractStreamDelta(step(4, 'tool', 'DONE'))).toBeNull();
    expect(agyBackend.extractStreamDelta(step(1, 'agent_response', 'DONE'))).toBeNull();
    expect(agyBackend.extractStreamDelta(init)).toBeNull();
  });

  it('takes back the text of an attempt that failed', () => {
    expect(agyBackend.extractStreamDelta(step(3, 'agent_response', 'ERROR'))).toEqual({
      type: 'discard_text',
    });
  });

  it('knows the session from the first line', () => {
    expect(agyBackend.extractSessionId(init)).toBe(ID);
    expect(agyBackend.extractSessionId(says(3, 'Hi'))).toBeNull();
    expect(agyBackend.extractSessionId('not json')).toBeNull();
  });
});
