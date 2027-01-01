/**
 * Antigravity CLI (`agy`) backend implementation. Measured on agy 1.6.1; see ADR 0028.
 *
 * Pure like the other backends, with one difference in kind: agy has no flag for a system prompt
 * or a tool list. Both live in an agent file, and permissions in a settings file, so a run is
 * planned as argv, stdin and files (FileBackend), and the runner writes the files.
 *
 * Commands run in agy's own sandbox. It reaches the user's files, and the web when the run has a web
 * tool, but not sudo, systemd, Docker, ~/.config except the grants it names, localhost or any
 * address given as an IP. An ordinary run goes without it only with `hostAccess`, and then its
 * commands can do all the user can.
 * A `web-reader` run is instead wrapped in Reclaw's outer sandbox: agy's inner sandbox is off, and
 * its commands run in the outer one (ADR 0017).
 */

import { join } from 'node:path';
import { type UnknownRecord, isRecord } from '../../core/is-record.js';
import { AGY_CHAT_AGENT_NAME, AGY_SCHEDULED_AGENT_NAME } from '../../core/transcript-records.js';
import { assertNever } from '../../core/types.js';
import { parseJsonLine } from './json-line.js';
import type {
  AgentSessionKind,
  ContextFile,
  FileBackend,
  LaunchOptions,
  LaunchPlan,
  ParsedOutput,
  RunIsolation,
  StreamDelta,
} from './types.js';

// ─── Tools ────────────────────────────────────────────────────────────────────

type AgyTool =
  | 'read_file'
  | 'edit_file'
  | 'write_file'
  | 'run_command'
  | 'search_web'
  | 'invoke_subagent';

/**
 * Reclaw's tool names as agy's. Only names agy knows may reach the agent file: an unknown one
 * ends the run before it starts. agy has no tool that fetches a URL, so WebFetch opens the web to
 * commands and grants no tool. Names that are missing here (recall, TodoWrite, …) have no
 * equivalent either; workspace/CLAUDE.md tells the agent how to reach its memory by command.
 */
const AGY_TOOLS: ReadonlyMap<string, readonly AgyTool[]> = new Map([
  ['Read', ['read_file']],
  ['Glob', ['read_file']],
  ['Grep', ['read_file']],
  ['Find', ['read_file']],
  ['Ls', ['read_file']],
  ['Write', ['write_file']],
  ['Edit', ['edit_file']],
  ['NotebookEdit', ['read_file', 'edit_file']],
  ['Bash', ['run_command']],
  ['WebSearch', ['search_web']],
  ['Task', ['invoke_subagent']],
  ['subagent', ['invoke_subagent']],
]);

/**
 * `WebSearch(*)` is the whole tool. A narrower selector such as `Bash(git:*)` grants nothing: agy
 * cannot enforce it, and granting the whole tool would widen it.
 */
const wholeToolName = (tool: string): string | null =>
  tool.endsWith('(*)') ? tool.slice(0, -'(*)'.length) : tool.includes('(') ? null : tool;

/** Where a run's commands run, if it may run any. */
type Commands =
  | { readonly kind: 'none' }
  | { readonly kind: 'sandbox' }
  | { readonly kind: 'outer-sandbox' }
  | { readonly kind: 'host' };

type Grants = Readonly<{
  tools: ReadonlySet<AgyTool>;
  commands: Commands;
  isolation: RunIsolation;
  /** Whether this is a scheduled job, whose reply continues as a chat turn. */
  sessionKind: AgentSessionKind;
  web: boolean;
  /** Whether the run may use the configured skills. */
  skills: boolean;
  /** Whether the run may use cortex memory. */
  memory: boolean;
}>;

function commandsFor(isolation: RunIsolation, canRunCommands: boolean): Commands {
  if (!canRunCommands) return { kind: 'none' };
  if (isolation === 'outer-sandbox') return { kind: 'outer-sandbox' };
  return isolation === 'host' ? { kind: 'host' } : { kind: 'sandbox' };
}

function grantsFor({ allowedTools, isolation, sessionKind }: LaunchOptions): Grants {
  const names = new Set(allowedTools.map(wholeToolName).filter((name) => name !== null));
  const tools = new Set([...names].flatMap((name) => AGY_TOOLS.get(name) ?? []));
  const outerSandbox = isolation === 'outer-sandbox';
  const web = names.has('WebSearch') || names.has('WebFetch');
  const commands = commandsFor(isolation, tools.has('run_command'));
  return {
    tools,
    commands,
    isolation,
    sessionKind,
    web,
    skills: !outerSandbox && names.has('Skill'),
    memory: !outerSandbox && names.has('recall'),
  };
}

// ─── Launch ───────────────────────────────────────────────────────────────────

export const CORTEX_MEMORY_CONTEXT_PATH = '.claude/cortex-memory.local.md';

const SHELL_SAFE_WORD = /^[A-Za-z0-9_/.@%+=:,-]+$/;

/** Pure: quote a value for a POSIX shell command when it contains anything but safe word chars. */
export function shellWord(value: string): string {
  return SHELL_SAFE_WORD.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

const AGENT = AGY_CHAT_AGENT_NAME;
const SCHEDULED_AGENT = AGY_SCHEDULED_AGENT_NAME;
/** The agent a run can delegate to. agy has none of its own, and calls only those the main one names. */
const HELPER = 'helper';
const SETTINGS = 'settings.json';
const PROMPT = 'prompt.md';

/** agy silently cuts a message off somewhere above 190 KB. A longer one goes to a file. */
export const MAX_MESSAGE_BYTES = 150_000;

const SANDBOX_REACH = `They reach the web (read a URL with \`curl\`) and the user's files, but not sudo, systemd, Docker, ~/.config except the grants this run names, anything listening on this machine, or any address given as an IP. A service you cannot reach from here is not known to be down: say that you cannot check it.

You can edit, test and commit in the user's repositories.`;

const SANDBOX_NO_GITHUB =
  'You have no GitHub login or SSH key, so you cannot push or open a pull request: leave the work committed on a branch, and tell the user which one to push.';

const GITHUB_PUSH = `SSH is unreachable in this sandbox: push over HTTPS with \`gh\`'s credential helper, \`git -c credential.helper='!gh auth git-credential' push https://github.com/OWNER/REPO.git BRANCH\`, then run \`gh pr create\`.`;

const SANDBOX_GITHUB = `The GitHub CLI's config is mounted read-only and \`gh\` is logged in as the user, so you can push and open pull requests. ${GITHUB_PUSH}`;

const SANDBOX_REPLY_GITHUB = `Once the user replies to you, they run as a chat turn in the same sandbox with the GitHub CLI's config mounted read-only, so you can push and open pull requests then. ${GITHUB_PUSH}`;

const OUTER_SANDBOX_REACH = `Your commands run in Reclaw's outer sandbox, with agy's own command sandbox off. They reach the public web and only the files granted to this run, not sudo, systemd, Docker, ~/.config, localhost, private or local-network addresses, or non-web ports. Use \`curl\` for WebFetch: this run has no separate URL-fetch tool. A service you cannot reach from here is not known to be down: say that you cannot check it.`;

const hasGithub = ({ commands, sessionKind, web }: Grants): boolean =>
  commands.kind === 'sandbox' && sessionKind === 'chat' && web;

type SandboxReach =
  | Readonly<{ kind: 'github' }>
  | Readonly<{ kind: 'no-github'; sessionKind: AgentSessionKind }>;

function sandboxReach(reach: SandboxReach): string {
  if (reach.kind === 'github') return `${SANDBOX_REACH}\n\n${SANDBOX_GITHUB}`;
  const noGithub = `${SANDBOX_REACH}\n\n${SANDBOX_NO_GITHUB}`;
  return reach.sessionKind === 'scheduled' ? `${noGithub}\n\n${SANDBOX_REPLY_GITHUB}` : noGithub;
}

/**
 * What the agent is told about its commands. agy keeps the system prompt a conversation started
 * with, and a reply to a host run is in the sandbox: that run is told now, or the reply reports
 * every service it cannot reach as down. A scheduled sandboxed run is told that the user's reply,
 * which continues as a chat turn, gets the GitHub login.
 */
function commandNotes(grants: Grants): readonly string[] {
  const { commands } = grants;
  switch (commands.kind) {
    case 'none':
      return [];
    case 'sandbox': {
      const reach: SandboxReach = hasGithub(grants)
        ? { kind: 'github' }
        : { kind: 'no-github', sessionKind: grants.sessionKind };
      return [`# Commands\n\nYour commands run in a sandbox. ${sandboxReach(reach)}`];
    }
    case 'outer-sandbox':
      return [`# Commands\n\n${OUTER_SANDBOX_REACH}`];
    case 'host':
      // The reply to a host run is a chat turn, which has the GitHub login in its sandbox.
      return [
        `# Commands\n\nIn your first task your commands run on the host, with all the user can do. Once the user replies to you, they run in a sandbox instead, and from then on this holds:\n\n${sandboxReach({ kind: 'github' })}`,
      ];
    default:
      return assertNever(commands);
  }
}

const contextSection = ({ path, text }: ContextFile): string => `# From ${path}\n\n${text.trim()}`;

/**
 * For an ordinary run, cortex memory reaches the model in one place only: through the per-turn hook
 * when it is active, through the static prompt as a fallback when it is not, and never without the
 * `recall` grant. A run in Reclaw's outer sandbox gets none of the host context: no `CLAUDE.md`, no
 * static memory and no hook.
 */
function contextForInstructions(
  context: readonly ContextFile[],
  grants: Grants,
  cortexAgyHookScript: string | null,
): readonly ContextFile[] {
  if (grants.isolation === 'outer-sandbox') return [];
  const keepMemory = grants.memory && cortexAgyHookScript === null;
  return keepMemory ? context : context.filter(({ path }) => path !== CORTEX_MEMORY_CONTEXT_PATH);
}

function instructions(
  { appendSystemPrompt, context, cortexAgyHookScript }: LaunchOptions,
  grants: Grants,
): string {
  return [
    appendSystemPrompt ?? "Do what the user's message asks.",
    ...commandNotes(grants),
    ...contextForInstructions(context, grants, cortexAgyHookScript).map(contextSection),
  ].join('\n\n');
}

/** Discriminated role for an agy agent file; only the main agent carries a custom name and hooks. */
type AgentFileRole =
  | Readonly<{ kind: 'main'; name: string; hooksFile: string | null }>
  | Readonly<{ kind: 'helper' }>;

/** What sets the main agent and its helper apart. */
function roleFields(role: AgentFileRole): readonly string[] {
  return role.kind === 'main'
    ? [`name: ${role.name}`, 'description: Reclaw', 'mainAgent: true', 'subagent: false']
    : [
        `name: ${HELPER}`,
        'description: Does one task you describe in full, in a context of its own, and reports back.',
        'mainAgent: false',
        'subagent: true',
      ];
}

type AgentFileFacts = Readonly<{ tools: ReadonlySet<AgyTool>; sandboxed: boolean }>;

/** An agent file: a JSON value is also a YAML value, so nothing needs escaping by hand. */
function agentFile(
  role: AgentFileRole,
  body: string,
  { tools, sandboxed }: AgentFileFacts,
  skills: readonly string[],
): string {
  const hooksFile = role.kind === 'main' ? role.hooksFile : null;
  return [
    '---',
    ...roleFields(role),
    `tools: ${JSON.stringify([...tools])}`,
    ...(tools.has('invoke_subagent') ? [`agents: ${JSON.stringify([HELPER])}`] : []),
    // Skills are announced by the default components. Without skills those only cost tokens.
    ...(skills.length > 0
      ? [`skills: ${JSON.stringify(skills)}`]
      : ['excludeDefaultComponents: true']),
    ...(hooksFile !== null ? [`hooks: ${JSON.stringify([hooksFile])}`] : []),
    // Nothing from the working directory or ~/.gemini joins in: only what this file names.
    'inheritCustomizations: false',
    'inheritMcp: false',
    `commandExecutionPolicy: ${sandboxed ? 'sandbox' : 'off'}`,
    'model: inherit',
    '---',
    '',
    body,
    '',
  ].join('\n');
}

/** Cortex's per-turn recall hook, when the run has the grant and the script exists. */
function cortexHook(
  opts: LaunchOptions,
  grants: Grants,
  plugin: string,
): Readonly<{ file: string; contents: string; path: string }> | null {
  if (!grants.memory || opts.cortexAgyHookScript === null) return null;
  return {
    file: `${plugin}/hooks.json`,
    contents: JSON.stringify({
      cortex: {
        PreInvocation: [
          {
            type: 'command',
            command: `bash ${shellWord(opts.cortexAgyHookScript)} pre-invocation`,
            timeout: 35,
          },
        ],
      },
    }),
    path: join(opts.runDirectory, plugin, 'hooks.json'),
  };
}

/**
 * What runs without asking; headless agy refuses the rest. There is deliberately no `command(…)`
 * rule while agy's own sandbox is on: agy's docs let a command that matches one leave it.
 */
function settingsFile(
  grants: Grants,
  promptPath: string | null,
  cwd: string,
  gitDirectories: readonly string[],
  configHome: string,
): string {
  const { tools, commands, web, isolation } = grants;
  const github = hasGithub(grants);
  // `write_file(*)` opens non-workspace paths only; agy treats both `cwd` and `--add-dir` as
  // workspace roots (mounted read-only unless explicitly listed), so listing `cwd` and its git
  // directories unlocks them while leaving the `--add-dir` run directory read-only.
  const writablePaths = [...new Set([cwd, ...gitDirectories].filter((path) => path !== ''))];
  return JSON.stringify({
    // Empty on purpose. Without this key a headless run is in auto mode, where another model
    // approves leaving the sandbox.
    agentMode: '',
    toolPermission: commands.kind === 'sandbox' ? 'proceed-in-sandbox' : 'request-review',
    enableTerminalSandbox: isolation !== 'outer-sandbox' && commands.kind !== 'host',
    allowNonWorkspaceAccess: tools.has('read_file') || tools.has('write_file'),
    permissions: {
      allow: [
        ...(tools.has('read_file') ? ['read_file(*)'] : []),
        ...(promptPath !== null ? [`read_file(${promptPath})`] : []),
        // agy's own sandbox mounts what may be read; without the store no program in it starts on NixOS.
        ...(commands.kind === 'sandbox' ? ['read_file(/nix/store)'] : []),
        // A chat turn with the web gets the login read-only; scheduled runs do not.
        ...(github ? [`read_file(${join(configHome, 'gh')})`] : []),
        // Without agy's own sandbox a headless run refuses every command that no rule allows.
        ...(commands.kind === 'host' || commands.kind === 'outer-sandbox' ? ['command(*)'] : []),
        ...(tools.has('write_file') || tools.has('edit_file')
          ? ['write_file(*)', ...writablePaths.map((path) => `write_file(${path})`)]
          : []),
        ...(web ? ['read_url(*)'] : []),
      ],
      deny: [],
    },
  });
}

function commandLine(opts: LaunchOptions, agentName: string): readonly string[] {
  const { runDirectory, modelSelection, resumeSessionId } = opts;
  return [
    'agy',
    // Print mode, with the prompt on stdin: agy reads stdin only as stream-json.
    '-p=',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    // The runner has the deadline.
    '--print-timeout',
    '0s',
    // A shared server would run the commands outside this run's containment and environment.
    '--no-server',
    '--disable-slash-commands',
    '--add-dir',
    runDirectory,
    '--agent',
    agentName,
    '--settings',
    join(runDirectory, SETTINGS),
    ...(modelSelection?.model ? ['--model', modelSelection.model] : []),
    ...(resumeSessionId ? ['--conversation', resumeSessionId] : []),
  ];
}

function planLaunch(opts: LaunchOptions): LaunchPlan {
  const { prompt, runDirectory, cwd, gitDirectories } = opts;
  // Chat runs keep the `reclaw` agent; scheduled jobs get their own so transcript consumers can tell them apart.
  const agentName = opts.sessionKind === 'scheduled' ? SCHEDULED_AGENT : AGENT;
  const plugin = `.agents/plugins/${agentName}`;
  const promptPath =
    Buffer.byteLength(prompt, 'utf8') > MAX_MESSAGE_BYTES ? join(runDirectory, PROMPT) : null;
  const grants = grantsFor(opts);
  // A run that must read its prompt gets the tool for it. The settings still see `grants`, so the
  // tool opens that one file and no other.
  const mainTools = new Set(grants.tools);
  if (promptPath !== null) mainTools.add('read_file');
  const message =
    promptPath === null
      ? prompt
      : `My message is too long to send here. Read all of ${promptPath}, in parts if needed, and do what it says.`;
  const skills = grants.skills ? opts.skillDirectories : [];
  const hook = cortexHook(opts, grants, plugin);
  const body = instructions(opts, grants);
  const sandboxed = grants.commands.kind === 'sandbox';
  // The helper has the same tools and limits, and cannot delegate further.
  const helperTools = new Set([...mainTools].filter((tool) => tool !== 'invoke_subagent'));

  return {
    argv: commandLine(opts, agentName),
    stdin: `${JSON.stringify({ event: 'user', message: { content: message } })}\n`,
    files: {
      [`${plugin}/plugin.json`]: JSON.stringify({ name: agentName }),
      [`${plugin}/agents/${agentName}.md`]: agentFile(
        { kind: 'main', name: agentName, hooksFile: hook?.path ?? null },
        body,
        { tools: mainTools, sandboxed },
        skills,
      ),
      ...(mainTools.has('invoke_subagent')
        ? {
            [`${plugin}/agents/${HELPER}.md`]: agentFile(
              { kind: 'helper' },
              body,
              { tools: helperTools, sandboxed },
              skills,
            ),
          }
        : {}),
      ...(hook !== null ? { [hook.file]: hook.contents } : {}),
      [SETTINGS]: settingsFile(grants, promptPath, cwd, gitDirectories, opts.configHome),
      ...(promptPath !== null ? { [PROMPT]: prompt } : {}),
    },
  };
}

// ─── Output parsing ───────────────────────────────────────────────────────────

/** A stream-json line, reduced to what reclaw reads from it. */
type AgyFrame =
  | { readonly kind: 'init'; readonly sessionId: string | null }
  | { readonly kind: 'answer'; readonly step: number; readonly text: string }
  /** The model's attempt at this step failed; agy tries again in a later step. */
  | { readonly kind: 'answer-failed'; readonly step: number }
  | { readonly kind: 'tool'; readonly step: number; readonly started: boolean }
  | {
      readonly kind: 'result';
      readonly sessionId: string | null;
      readonly error: string | null;
      readonly denied: readonly string[];
    };

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

function parseStep(step: unknown): AgyFrame | null {
  if (!isRecord(step) || typeof step.step_index !== 'number') return null;
  const { step_index: index, step_type: type, state } = step;
  if (type === 'tool' || type === 'subagent') {
    return { kind: 'tool', step: index, started: state === 'ACTIVE' };
  }
  if (type !== 'agent_response') return null;
  if (state === 'ERROR') return { kind: 'answer-failed', step: index };
  return {
    kind: 'answer',
    step: index,
    text: typeof step.text_delta === 'string' ? step.text_delta : '',
  };
}

function deniedActions(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const actions: readonly unknown[] = value;
  return actions.map((action) => (isRecord(action) && nonEmptyString(action.action)) || 'unnamed');
}

function parseResultFrame(result: UnknownRecord): AgyFrame {
  return {
    kind: 'result',
    sessionId: nonEmptyString(result.conversation_id),
    error:
      result.status === 'SUCCESS'
        ? null
        : (nonEmptyString(result.error)?.trim() ??
          `agy ended with status ${String(result.status)}`),
    denied: deniedActions(result.denied_actions),
  };
}

function parseAgyFrame(line: string): AgyFrame | null {
  const record = parseJsonLine(line);
  if (record === null) return null;
  if (record.event === 'init') {
    return { kind: 'init', sessionId: nonEmptyString(record.conversation_id) };
  }
  if (record.event === 'step_update') return parseStep(record.step_update);
  return record.event === 'result' && isRecord(record.result)
    ? parseResultFrame(record.result)
    : null;
}

/** The text of the latest answer step. */
type Answer = Readonly<{ step: number; text: string }>;

const NO_ANSWER: Answer = { step: -1, text: '' };

/**
 * The answer after one more frame. Only the last step's text is the reply: the result's own
 * `response` joins it to the narration of every step before. What precedes a tool call is
 * narration too, also when the run ends there.
 */
function nextAnswer(answer: Answer, frame: AgyFrame): Answer {
  switch (frame.kind) {
    case 'answer':
      return frame.step === answer.step
        ? { step: frame.step, text: answer.text + frame.text }
        : { step: frame.step, text: frame.text };
    case 'answer-failed':
      return { step: frame.step, text: '' };
    case 'tool':
      // An earlier step can still report: a background command that ends while agy answers.
      return frame.step > answer.step ? { step: frame.step, text: '' } : answer;
    case 'init':
    case 'result':
      return answer;
    default:
      return assertNever(frame);
  }
}

/** The conversation a frame names: only the first and the last do. */
const sessionIdOf = (frame: AgyFrame | null): string | null =>
  frame?.kind === 'init' || frame?.kind === 'result' ? frame.sessionId : null;

/**
 * Why an exit-0 run has no answer to deliver, when agy named no error. A refusal is `configuration`:
 * the same run is refused again here, and another backend can serve it.
 */
function missingAnswer(
  text: string | null,
  result: Extract<AgyFrame, { kind: 'result' }> | undefined,
): NonNullable<ParsedOutput['failure']> | null {
  if (result === undefined) return { kind: 'protocol', detail: 'the output ends without a result' };
  if (text !== null) return null;
  return result.denied.length > 0
    ? {
        kind: 'configuration',
        detail: `agy was refused a permission it needed: ${result.denied.join(', ')}`,
      }
    : { kind: 'protocol', detail: 'the run ended without an answer' };
}

function parseAgyOutput(rawOutput: string): ParsedOutput {
  const frames = rawOutput
    .split('\n')
    .map(parseAgyFrame)
    .filter((frame) => frame !== null);
  const text = frames.reduce(nextAnswer, NO_ANSWER).text.trim() || null;
  const sessionId = frames.map(sessionIdOf).findLast((id) => id !== null) ?? null;
  const result = frames.findLast((frame) => frame.kind === 'result');
  // agy's own error says more than what can be told from the shape of its output.
  if (result?.error) return { text, sessionId, errorMessage: result.error };
  return {
    text,
    sessionId,
    failure: missingAnswer(text, result),
    refusedActions: result?.denied ?? [],
  };
}

// ─── Environment ──────────────────────────────────────────────────────────────

/**
 * agy looks for its login in the desktop keyring, except in an SSH session: there it uses a file.
 * The homelab has no keyring, so `agy login` over SSH writes the file, and a service would not
 * find it. This makes agy use the file. It is in the 1.6.1 binary and not in the docs.
 */
export const withAgyFileLogin = <Env extends Record<string, string | undefined>>(env: Env) => ({
  ...env,
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
});

// ─── Backend ──────────────────────────────────────────────────────────────────

export const agyBackend: FileBackend = {
  name: 'agy',
  startsFrom: 'files',
  // agy reads neither file by itself: Claude's instructions for the workspace, and the memories
  // cortex keeps ready for a new session, which its hooks give Claude and Pi.
  contextFiles: ['CLAUDE.md', CORTEX_MEMORY_CONTEXT_PATH],
  reportsFailureInOutput: true,

  planLaunch,

  // The closed environment policy already leaves out GEMINI_API_KEY.
  cleanEnv: withAgyFileLogin,

  parseResult: parseAgyOutput,

  extractStreamDelta(line: string): StreamDelta | null {
    const frame = parseAgyFrame(line);
    if (frame?.kind === 'answer' && frame.text !== '') return { type: 'text', text: frame.text };
    if (frame?.kind === 'answer-failed') return { type: 'discard_text' };
    // agy marks no start of a new message; what follows a tool call is one.
    if (frame?.kind === 'tool' && frame.started) return { type: 'block_start', blockType: 'text' };
    return null;
  },

  extractSessionId(line: string): string | null {
    return sessionIdOf(parseAgyFrame(line));
  },
};
