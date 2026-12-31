import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Pane, type Tmux, type TmuxFailure, parsePanes } from '../core/tmux-pane.js';
import { type Result, err, ok } from '../core/types.js';
import type { SendOptions } from '../infra/telegram-send.js';
import {
  DID_NOT_WORK,
  NOTHING_TO_TYPE,
  NOT_SHOWN,
  NO_PANES,
  NO_SHELL,
  ONLY_IN_PRIVATE,
  PANE_GONE,
  SHOWN,
  WHICH_PANE,
  WRITE_NOW,
  createTmuxDesk,
} from './tmux-desk.js';

const CHAT = 7;
const GROUP = -100;
const EDGE = '─'.repeat(30);
const MENU = '  ❯ 1. Yes\n    2. No\n  ↑/↓ to navigate · enter to select · esc to cancel\n';

const parsed = parsePanes(
  [
    '%1\t11\t0\t0\t0\tclaude\t/dev/loom\t✳ Roadmap',
    '%2\t22\t0\t1\t0\tzsh\t/dev/notes\thomelab',
  ].join('\n'),
);
const PANES = parsed.ok ? parsed.value : [];

/** An agent with an input box: a paste goes in, and Enter sends it. */
function fakeAgent(start: { readonly box?: string | null; readonly panes?: readonly Pane[] } = {}) {
  let box = start.box === undefined ? '' : start.box;
  const keys: string[] = [];
  const agent = {
    keys,
    sent: [] as string[],
    /** What Enter does; the default sends what is in the box. */
    onEnter: () => {
      agent.sent.push(box ?? '');
      box = '';
    },
    onPause: () => {},
    onPaste: (text: string) => {
      box = `${box ?? ''}${text}`;
    },
    setBox: (next: string | null) => {
      box = next;
    },
    showsShell: false,
    failure: undefined as
      | { on: 'panes' | 'capture' | 'paste' | 'enter'; as: TmuxFailure }
      | undefined,
  };
  const orFail = <T>(on: string, act: () => T): Promise<Result<T, TmuxFailure>> =>
    Promise.resolve(agent.failure?.on === on ? err(agent.failure.as) : ok(act()));
  const tmux: Tmux = {
    panes: () => orFail('panes', () => start.panes ?? PANES),
    capture: (id) =>
      orFail('capture', () => {
        if (id !== '%1') return '$ make\n';
        return box === null
          ? MENU
          : `● Done.\n${EDGE}\n${agent.showsShell ? '!' : '❯'} ${box}\n${EDGE}\n`;
      }),
    paste: (id, text) =>
      orFail('paste', () => {
        keys.push(`paste ${id}`);
        agent.onPaste(text);
      }),
    pressEnter: (id) =>
      orFail('enter', () => {
        keys.push(`enter ${id}`);
        agent.onEnter();
      }),
  };
  return { agent, tmux };
}

function deskWith(options?: Parameters<typeof fakeAgent>[0]) {
  const { agent, tmux } = fakeAgent(options);
  const messages: { chatId: number; text: string; options: SendOptions | undefined }[] = [];
  const sendMessage = vi.fn(async (chatId: number, text: string, opts?: SendOptions) => {
    messages.push({ chatId, text, options: opts });
    return messages.length;
  });
  const desk = createTmuxDesk({
    tmux,
    telegram: { sendMessage },
    chatIds: [CHAT],
    pause: async () => agent.onPause(),
  });
  /** Replies to a message about the agent, as the user does who pressed its number, and gives the answer. */
  const tell = async (said: string): Promise<string | undefined> => {
    await desk.press(CHAT, 'tmux:look:%1:11');
    const answer = await desk.reply(CHAT, { messageId: 1, text: messages.at(-1)?.text }, said);
    return answer === null ? messages.at(-1)?.text : answer;
  };
  return { agent, tmux, desk, messages, sendMessage, tell };
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('the overview', () => {
  it('shows every pane, with a button for each', async () => {
    const { desk, messages } = deskWith();
    await desk.overview(CHAT);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toContain('1. Roadmap\nwindow 0 · claude in loom\n💤 waits for you');
    expect(messages[0]?.text).toContain('2. zsh\nwindow 1 · zsh in notes\n$ make');
    expect(messages[0]?.options).toEqual({
      plain: true,
      noPreview: true,
      buttons: [
        { text: '1', callbackData: 'tmux:look:%1:11' },
        { text: '2', callbackData: 'tmux:look:%2:22' },
      ],
    });
  });

  it('shows a pane whose screen cannot be read', async () => {
    const { agent, desk, messages } = deskWith();
    agent.failure = { on: 'capture', as: { kind: 'failed', detail: "can't find pane" } };
    await desk.overview(CHAT);
    expect(messages[0]?.text).toContain('Its screen could not be read.');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("can't find pane"));
  });

  it('says that no tmux runs, and that it has no panes', async () => {
    const none = deskWith({ panes: [] });
    await none.desk.overview(CHAT);
    expect(none.messages[0]?.text).toBe(NO_PANES);
    const { agent, desk, messages } = deskWith();
    agent.failure = { on: 'panes', as: { kind: 'not-running' } };
    await desk.overview(CHAT);
    expect(messages[0]?.text).toBe('No tmux is running on this machine.');
  });

  it('is shown in no group', async () => {
    const { desk, messages } = deskWith();
    await desk.overview(GROUP);
    expect(messages.map(({ text }) => text)).toEqual([ONLY_IN_PRIVATE]);
  });
});

describe('a press', () => {
  it('shows one pane, with buttons to write, look and go back', async () => {
    const { desk, messages } = deskWith();
    expect(await desk.press(CHAT, 'tmux:look:%1:11')).toBe(SHOWN);
    expect(messages[0]?.text).toBe(
      '🖥 Roadmap\n%1 · 11 · claude in loom\n💤 waits for you\n\n● Done.',
    );
    expect(messages[0]?.options?.buttons?.map(({ callbackData }) => callbackData)).toEqual([
      'tmux:write:%1:11',
      'tmux:look:%1:11',
      'tmux:all',
    ]);
    expect(await desk.press(CHAT, 'tmux:all')).toBe(SHOWN);
    expect(messages[1]?.text).toContain('🖥 tmux');
  });

  it('asks what to write, and types the answer', async () => {
    const { agent, desk, messages } = deskWith();
    expect(await desk.press(CHAT, 'tmux:write:%1:11')).toBe(WRITE_NOW);
    expect(messages[0]?.options).toMatchObject({ asks: { about: null } });
    await desk.reply(CHAT, { messageId: 1, text: messages[0]?.text }, 'go on');
    expect(agent.sent).toEqual(['go on']);
  });

  it.each(['look', 'write'])('of %s does nothing for a pane that is gone', async (kind) => {
    const { agent, desk, messages } = deskWith();
    expect(await desk.press(CHAT, `tmux:${kind}:%1:12`)).toBe(PANE_GONE);
    agent.failure = { on: 'panes', as: { kind: 'not-running' } };
    expect(await desk.press(CHAT, `tmux:${kind}:%1:11`)).toContain('No tmux is running');
    expect(messages).toEqual([]);
  });

  it('that breaks says so', async () => {
    const { desk, sendMessage } = deskWith();
    sendMessage.mockRejectedValueOnce(new Error('too long'));
    expect(await desk.press(CHAT, 'tmux:look:%1:11')).toBe(NOT_SHOWN);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('too long'));
  });

  it('leaves other buttons alone, and shows nothing in a group', async () => {
    const { desk, messages } = deskWith();
    expect(await desk.press(CHAT, 'fugue:show:abc')).toBeUndefined();
    expect(await desk.press(GROUP, 'tmux:all')).toBe(ONLY_IN_PRIVATE);
    expect(messages).toEqual([]);
  });
});

describe('a reply', () => {
  it('is typed into the agent and sent', async () => {
    const { agent, tell, messages } = deskWith();
    expect(await tell('fix the title\nand the date')).toBe(
      '🖥 Roadmap\n%1 · 11 · claude in loom\n\n✉️ Sent.',
    );
    expect(messages.at(-1)?.options?.buttons?.map(({ callbackData }) => callbackData)).toContain(
      'tmux:look:%1:11',
    );
    expect(agent.sent).toEqual(['fix the title\nand the date']);
    expect(agent.keys).toEqual(['paste %1', 'enter %1']);
  });

  it('gives the agent its own commands, and reclaw only /tmux', async () => {
    const { agent, tell } = deskWith();
    expect(await tell('/compact')).toContain('Sent.');
    expect(await tell('/tmux')).toBeUndefined();
    expect(await tell(' /TMUX now')).toBeUndefined();
    expect(agent.sent).toEqual(['/compact']);
  });

  it('is sent when the command opens a menu', async () => {
    const { agent, tell } = deskWith();
    agent.onEnter = () => agent.setBox(null);
    expect(await tell('/model')).toContain('Sent.');
  });

  it('is never typed into a menu, a question or a draft', async () => {
    const menu = deskWith({ box: null });
    expect(await menu.tell('no')).toContain('Nothing was typed. It asks something');
    const draft = deskWith({ box: 'half a thought' });
    expect(await draft.tell('no')).toContain('“half a thought”');
    expect([...menu.agent.keys, ...draft.agent.keys]).toEqual([]);
  });

  it('is never run as a command by the agent', async () => {
    const { agent, tell } = deskWith();
    expect(await tell('!rm -rf x')).toBe(NO_SHELL);
    agent.showsShell = true;
    expect(await tell('remove x')).toContain('shell mode');
    expect(agent.keys).toEqual([]);
  });

  it('waits for an agent that draws late, and presses nothing twice', async () => {
    const { agent, tell } = deskWith();
    let pauses = 0;
    let draw = () => {};
    const late = (act: () => void) => {
      pauses = 0;
      draw = act;
    };
    agent.onPause = () => {
      pauses += 1;
      if (pauses === 5) draw();
    };
    agent.onPaste = (text) => late(() => agent.setBox(text));
    agent.onEnter = () => late(() => agent.setBox(''));
    expect(await tell('hello')).toContain('Sent.');
    expect(agent.keys).toEqual(['paste %1', 'enter %1']);
  });

  it('gets no second Enter once the screen cannot be read', async () => {
    const { agent, tell } = deskWith();
    agent.onEnter = () => {
      agent.failure = { on: 'capture', as: { kind: 'failed', detail: 'gone' } };
    };
    expect(await tell('hello')).toContain('then the screen could not be read');
    expect(agent.keys).toEqual(['paste %1', 'enter %1']);
  });

  it.each([
    ['a completed word', 'see @src/core'],
    ['a menu of pi', '→ Auto-compact  true'],
  ])('gets no second Enter when the first left %s in the box', async (_, box) => {
    const { agent, tell } = deskWith();
    agent.onEnter = () => agent.setBox(box);
    expect(await tell('see @sr')).toContain('something else stands in the input');
    expect(agent.keys).toEqual(['paste %1', 'enter %1']);
  });

  it('gets no Enter when something else than the text is in the box', async () => {
    const { agent, tell } = deskWith();
    agent.onPaste = () => agent.setBox('somebody else typed');
    expect(await tell('hello')).toContain('Enter was not pressed');
    expect(agent.keys).toEqual(['paste %1']);
  });

  it('is never typed into a shell, or a pane that is gone', async () => {
    const { agent, desk, messages } = deskWith();
    const about = (ref: string) => ({ messageId: 1, text: `🖥 x\n${ref} · zsh in /` });
    expect(await desk.reply(CHAT, about('%2 · 22'), 'rm -rf x')).toBeNull();
    expect(messages.at(-1)?.text).toContain('No agent runs there');
    expect(await desk.reply(CHAT, about('%1 · 12'), 'hello')).toBe(PANE_GONE);
    expect(agent.keys).toEqual([]);
  });

  it('is not sent when it is not seen in the box', async () => {
    const { agent, tell } = deskWith();
    agent.onPaste = () => agent.setBox(null);
    expect(await tell('hello')).toContain('Enter was not pressed');
    expect(agent.keys).toEqual(['paste %1']);
  });

  it('presses Enter once more when the first closed a list, and no third time', async () => {
    const { agent, tell } = deskWith();
    const send = agent.onEnter;
    agent.onEnter = () => {
      agent.onEnter = send;
    };
    expect(await tell('see @src')).toContain('Sent.');
    expect(agent.sent).toEqual(['see @src']);
    agent.keys.length = 0;
    agent.onEnter = () => {};
    expect(await tell('again')).toContain('Enter did not send it');
    expect(agent.keys).toEqual(['paste %1', 'enter %1', 'enter %1']);
  });

  it.each(['paste', 'enter'] as const)('says that tmux failed at %s', async (on) => {
    const { agent, tell } = deskWith();
    agent.failure = { on, as: { kind: 'failed', detail: 'no space' } };
    expect(await tell('hello')).toContain('tmux did not do it: no space');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('no space'));
    expect(agent.sent).toEqual([]);
  });

  it('is not typed when nothing of it is text', async () => {
    const { agent, tell } = deskWith();
    expect(await tell('\u001b')).toBe(NOTHING_TO_TYPE);
    expect(agent.keys).toEqual([]);
  });

  it('is answered when something breaks: the update must not come again', async () => {
    const { tmux, tell } = deskWith();
    vi.spyOn(tmux, 'paste').mockRejectedValueOnce(new Error('broken'));
    expect(await tell('hello')).toBe(DID_NOT_WORK);
    expect(await tell('hello')).toContain('Sent.');
  });

  it('waits for the one before it', async () => {
    const { agent, tell } = deskWith();
    await Promise.all([tell('one'), tell('two')]);
    expect(agent.sent).toEqual(['one', 'two']);
  });

  it('to the overview asks for a pane, and to anything else is not taken', async () => {
    const { desk, messages } = deskWith();
    await desk.overview(CHAT);
    const overview = { messageId: 1, text: messages[0]?.text };
    expect(await desk.reply(CHAT, overview, 'hello')).toBe(WHICH_PANE);
    expect(await desk.reply(CHAT, { messageId: 1, text: 'hi' }, 'hello')).toBeUndefined();
    expect(await desk.reply(CHAT, { messageId: 1, text: undefined }, 'hello')).toBeUndefined();
    expect(await desk.reply(GROUP, overview, 'hello')).toBe(ONLY_IN_PRIVATE);
  });

  it('is not written to the log', async () => {
    const { tell, desk, messages, sendMessage } = deskWith();
    await tell('a secret');
    const to = { messageId: 1, text: messages.at(-1)?.text };
    sendMessage.mockRejectedValueOnce(new Error('offline'));
    await desk.reply(CHAT, to, 'another secret');
    const logged = [console.info, console.warn, console.error].flatMap((log) =>
      vi.mocked(log).mock.calls.flat(),
    );
    expect(logged).toEqual([
      '[tmux] A message for pane %1: sent',
      '[tmux] A message for pane %1: sent',
      '[tmux] A message was not passed on: offline',
    ]);
  });
});
