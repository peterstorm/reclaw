import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Pane, type Tmux, type TmuxFailure, parsePanes } from '../core/tmux-pane.js';
import { type Result, err, ok } from '../core/types.js';
import type { SendOptions } from '../infra/telegram-send.js';
import {
  ANSWERED,
  DID_NOT_WORK,
  LOOK_FIRST,
  NOTHING_TO_TYPE,
  NOT_SHOWN,
  NO_PANES,
  NO_SHELL,
  ONLY_IN_PRIVATE,
  PANE_GONE,
  SEE_BELOW,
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
    /** What it shows in place of the box. */
    menu: MENU,
    onArrows: (_down: number) => {},
    failure: undefined as
      | { on: 'panes' | 'capture' | 'paste' | 'enter' | 'arrows'; as: TmuxFailure }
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
          ? agent.menu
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
    pressArrows: (id, down) =>
      orFail('arrows', () => {
        keys.push(`arrows ${id} ${down}`);
        agent.onArrows(down);
      }),
  };
  return { agent, tmux };
}

function deskWith(options?: Parameters<typeof fakeAgent>[0], chatIds: readonly number[] = [CHAT]) {
  const { agent, tmux } = fakeAgent(options);
  const messages: { chatId: number; text: string; options: SendOptions | undefined }[] = [];
  const sendMessage = vi.fn(async (chatId: number, text: string, opts?: SendOptions) => {
    messages.push({ chatId, text, options: opts });
    return messages.length;
  });
  const clock = { now: 0 };
  const desk = createTmuxDesk({
    tmux,
    telegram: { sendMessage },
    chatIds,
    pause: async () => agent.onPause(),
    now: () => clock.now,
  });
  /** Replies to a message about the agent, as the user does who pressed its number, and gives the answer. */
  const tell = async (said: string): Promise<string | undefined> => {
    await desk.press(CHAT, 'tmux:look:%1:11');
    const answer = await desk.reply(CHAT, { messageId: 1, text: messages.at(-1)?.text }, said);
    return answer === null ? messages.at(-1)?.text : answer;
  };
  return { agent, tmux, desk, messages, sendMessage, tell, clock };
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

const PERMISSION = ['Yes', 'Yes, and always allow access to /tmp from this project', 'No'];
const QUESTION = ['Tea', 'Coffee', 'Type something else'];

/** An agent that asks: arrows move the mark, Enter chooses, and a paste goes into the row for own words. */
function deskThatAsks(
  rows: readonly string[],
  title = rows === QUESTION ? 'Ask · Drink' : 'Bash command',
  chatIds: readonly number[] = [CHAT],
) {
  const it = deskWith({ box: null }, chatIds);
  const { agent } = it;
  const state = { marked: 0, rows: [...rows], about: 'touch made.txt', chosen: [] as string[] };
  const draw = () => {
    const shown = state.rows.map((row, i) => ` ${i === state.marked ? '❯' : ' '} ${i + 1}. ${row}`);
    agent.menu = ['● Going on.', '─'.repeat(70), ` ${title}`, ` ${state.about}`, ...shown, ''].join(
      '\n',
    );
  };
  agent.onArrows = (down) => {
    state.marked += down;
    draw();
  };
  agent.onPaste = (text) => {
    state.rows[state.marked] = text;
    draw();
  };
  agent.onEnter = () => {
    state.chosen.push(state.rows[state.marked] ?? '');
    agent.setBox('');
  };
  draw();
  const look = () => it.desk.press(CHAT, 'tmux:look:%1:11');
  const buttons = () => it.messages.at(-1)?.options?.buttons ?? [];
  const dataOf = (text: string): string => {
    const button = buttons().find((one) => one.text === text);
    if (button === undefined) throw new Error(`no button ${text}`);
    return button.callbackData;
  };
  return { ...it, state, draw, look, buttons, dataOf, last: () => it.messages.at(-1)?.text };
}

describe('an answer', () => {
  it('has a button, but not when it allows more than this once', async () => {
    const { look, buttons } = deskThatAsks(PERMISSION);
    await look();
    expect(buttons().map(({ text }) => text)).toEqual([
      '1. Yes',
      '3. No',
      '🔄 Look again',
      '🖥 All',
    ]);
    for (const { callbackData } of buttons()) expect(callbackData.length).toBeLessThanOrEqual(64);
  });

  it('is marked first, then given', async () => {
    const { agent, desk, state, look, dataOf, last } = deskThatAsks(PERMISSION);
    await look();
    expect(await desk.press(CHAT, dataOf('3. No'))).toBe(ANSWERED);
    expect(agent.keys).toEqual(['arrows %1 2', 'enter %1']);
    expect(state.chosen).toEqual(['No']);
    expect(last()).toContain('✅ Answered: No\n\n💤 waits for you');
  });

  it('counts from the row that is marked now', async () => {
    const { agent, desk, state, look, dataOf } = deskThatAsks(PERMISSION);
    await look();
    const yes = dataOf('1. Yes');
    agent.onArrows(2);
    await desk.press(CHAT, yes);
    expect(agent.keys).toEqual(['arrows %1 -2', 'enter %1']);
    expect(state.chosen).toEqual(['Yes']);
  });

  it('is not given to another question than its own', async () => {
    const { agent, desk, state, draw, look, dataOf, last } = deskThatAsks(PERMISSION);
    await look();
    const yes = dataOf('1. Yes');
    state.about = 'rm -rf everything';
    draw();
    expect(await desk.press(CHAT, yes)).toBe(SEE_BELOW);
    expect(last()).toContain('That question is not there any more');
    expect(last()).toContain('rm -rf everything');
    agent.setBox('');
    expect(await desk.press(CHAT, yes)).toBe(SEE_BELOW);
    expect(agent.keys).toEqual([]);
  });

  it('is not given for a button that was never there', async () => {
    const { agent, desk, look, dataOf } = deskThatAsks(PERMISSION);
    await look();
    const always = dataOf('1. Yes').replace(':1:', ':2:');
    expect(await desk.press(CHAT, always)).toBe(SEE_BELOW);
    expect(agent.keys).toEqual([]);
  });

  it('is given once when its button is pressed twice', async () => {
    const { desk, state, look, dataOf } = deskThatAsks(PERMISSION);
    await look();
    const yes = dataOf('1. Yes');
    const said = await Promise.all([desk.press(CHAT, yes), desk.press(CHAT, yes)]);
    expect(said).toEqual([ANSWERED, SEE_BELOW]);
    expect(state.chosen).toEqual(['Yes']);
  });

  it('gets no Enter when the mark is not seen on it, or the question changed under it', async () => {
    const still = deskThatAsks(PERMISSION);
    await still.look();
    still.agent.onArrows = () => {};
    expect(await still.desk.press(CHAT, still.dataOf('3. No'))).toBe(SEE_BELOW);
    expect(still.last()).toContain('Enter was not pressed');
    const other = deskThatAsks(PERMISSION);
    await other.look();
    other.agent.onArrows = (down) => {
      other.state.marked += down;
      other.state.about = 'rm -rf everything';
      other.draw();
    };
    await other.desk.press(CHAT, other.dataOf('3. No'));
    expect([...still.agent.keys, ...other.agent.keys]).toEqual(['arrows %1 2', 'arrows %1 2']);
  });

  it('says that the question stays, or that nothing can be seen, and presses once', async () => {
    const stays = deskThatAsks(PERMISSION);
    await stays.look();
    stays.agent.onEnter = () => {};
    await stays.desk.press(CHAT, stays.dataOf('1. Yes'));
    expect(stays.last()).toContain('the question is still there');
    const blind = deskThatAsks(PERMISSION);
    await blind.look();
    blind.agent.onEnter = () => {
      blind.agent.failure = { on: 'capture', as: { kind: 'failed', detail: 'gone' } };
    };
    await blind.desk.press(CHAT, blind.dataOf('1. Yes'));
    expect(blind.last()).toContain('then the screen could not be read');
    expect(
      [...stays.agent.keys, ...blind.agent.keys].filter((key) => key === 'enter %1'),
    ).toHaveLength(2);
  });

  it('is never said to be worth another press when only the report was lost', async () => {
    const { desk, state, look, dataOf, sendMessage } = deskThatAsks(PERMISSION);
    await look();
    sendMessage.mockRejectedValueOnce(new Error('offline'));
    expect(await desk.press(CHAT, dataOf('1. Yes'))).toBe(LOOK_FIRST);
    expect(state.chosen).toEqual(['Yes']);
  });

  it('is not said to be given while the agent draws what comes next', async () => {
    const { agent, desk, look, dataOf, last } = deskThatAsks(PERMISSION);
    await look();
    agent.onEnter = () => {
      agent.menu = 'half a scr';
    };
    await desk.press(CHAT, dataOf('1. Yes'));
    expect(last()).toContain('then the screen could not be read');
  });

  it('does not hold up a look at another pane', async () => {
    const { agent, desk, look, dataOf, messages } = deskThatAsks(PERMISSION);
    await look();
    agent.onArrows = () => {};
    const answer = desk.press(CHAT, dataOf('3. No'));
    await desk.press(CHAT, 'tmux:look:%2:22');
    expect(messages.at(-1)?.text).toContain('zsh in notes');
    await answer;
  });

  it.each(['arrows', 'enter'] as const)('says that tmux failed at %s', async (on) => {
    const { agent, desk, look, dataOf, last } = deskThatAsks(PERMISSION);
    await look();
    agent.failure = { on, as: { kind: 'failed', detail: 'no space' } };
    expect(await desk.press(CHAT, dataOf('3. No'))).toBe(SEE_BELOW);
    expect(last()).toContain('no space');
  });

  it('of a pane that is gone is not given', async () => {
    const { agent, desk, look, dataOf } = deskThatAsks(PERMISSION);
    await look();
    expect(await desk.press(CHAT, dataOf('1. Yes').replace(':11:', ':12:'))).toBe(PANE_GONE);
    expect(agent.keys).toEqual([]);
  });
});

describe('an answer in own words', () => {
  it('is written into its row, and given', async () => {
    const { agent, tell, state } = deskThatAsks(QUESTION);
    expect(await tell('green tea, please')).toContain('✅ Answered: green tea, please');
    expect(agent.keys).toEqual(['arrows %1 2', 'paste %1', 'enter %1']);
    expect(state.chosen).toEqual(['green tea, please']);
  });

  it('may begin with a no, and may scroll the screen', async () => {
    const { agent, tell, state } = deskThatAsks(QUESTION);
    const write = agent.onPaste;
    agent.onPaste = (text) => {
      write(text);
      agent.menu = agent.menu.replace('● Going on.\n', '');
    };
    expect(await tell('No, use the other one')).toContain('✅ Answered: No, use the other one');
    expect(state.chosen).toEqual(['No, use the other one']);
  });

  it('gets no Enter when the question changes under it', async () => {
    const { agent, tell, state, draw } = deskThatAsks(QUESTION);
    const write = agent.onPaste;
    agent.onPaste = (text) => {
      state.about = 'Delete it?';
      write(text);
      draw();
    };
    expect(await tell('milk')).toContain('Enter was not pressed');
    expect(agent.keys).toEqual(['arrows %1 2', 'paste %1']);
  });

  it('is not given in reply to a message about something else', async () => {
    const { agent, desk, state, draw, look, last } = deskThatAsks(QUESTION);
    await look();
    const about = { messageId: 1, text: last() };
    state.about = 'Delete it?';
    draw();
    await desk.reply(CHAT, about, 'yes, tea');
    expect(last()).toContain('Nothing was typed.');
    expect(last()).toContain('Delete it?');
    expect(agent.keys).toEqual([]);
  });

  it('is not written over what stands there, and not into a permission', async () => {
    const half = deskThatAsks(['Tea', 'Coffee', 'half a thought']);
    expect(await deskThatAsks(PERMISSION).tell('no')).toContain('Nothing was typed.');
    half.agent.menu = half.agent.menu.replace('Bash command', 'Ask · Drink');
    expect(await half.tell('milk')).toContain('Nothing was typed.');
    expect(half.agent.keys).toEqual([]);
  });

  it('gets no Enter when it is not seen in its row', async () => {
    const { agent, tell } = deskThatAsks(QUESTION);
    agent.onPaste = () => {};
    expect(await tell('milk')).toContain('Enter was not pressed');
    expect(agent.keys).toEqual(['arrows %1 2', 'paste %1']);
  });

  it.each(['arrows', 'paste'] as const)('says that tmux failed at %s', async (on) => {
    const { agent, tell } = deskThatAsks(QUESTION);
    agent.failure = { on, as: { kind: 'failed', detail: 'no space' } };
    expect(await tell('milk')).toContain('no space');
  });
});

describe('a round', () => {
  it('tells once of an agent that waits for an answer, with the buttons', async () => {
    const { desk, clock, messages, buttons, last } = deskThatAsks(PERMISSION);
    await desk.round();
    expect(messages).toEqual([]);
    clock.now = 60_000;
    await desk.round();
    await desk.round();
    expect(messages).toHaveLength(1);
    expect(last()).toContain('%1 · 11 · claude in loom\n🔔 It waits for your answer.');
    expect(buttons()[0]?.text).toBe('1. Yes');
  });

  it.each([
    ['for good', { error_code: 403, description: 'Forbidden: bot was blocked by the user' }, 0],
    ['for now', new Error('offline'), 3],
  ])('tells each user once, when another cannot be reached %s', async (_, failure, tries) => {
    const OTHER = 8;
    const desk = deskThatAsks(PERMISSION, 'Bash command', [OTHER, CHAT]);
    const send = desk.sendMessage.getMockImplementation();
    const failed: number[] = [];
    desk.sendMessage.mockImplementation(async (chatId, ...rest) => {
      if (chatId === CHAT) return send?.(chatId, ...rest) ?? 0;
      failed.push(chatId);
      throw failure;
    });
    await desk.desk.round();
    desk.clock.now = 60_000;
    for (let i = 0; i < 4; i++) await desk.desk.round();
    expect(desk.messages.map(({ chatId }) => chatId)).toEqual([CHAT]);
    expect(failed).toHaveLength(1 + tries);
  });

  it('tells again when the message did not go out', async () => {
    const { desk, clock, messages, sendMessage } = deskThatAsks(PERMISSION);
    await desk.round();
    clock.now = 60_000;
    sendMessage.mockRejectedValueOnce(new Error('offline'));
    await desk.round();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('offline'));
    expect(messages).toEqual([]);
    await desk.round();
    expect(messages).toHaveLength(1);
  });

  it('says once why it cannot look, and keeps what it knows', async () => {
    const { agent, desk, clock, messages } = deskThatAsks(PERMISSION);
    await desk.round();
    agent.failure = { on: 'panes', as: { kind: 'not-running' } };
    await desk.round();
    await desk.round();
    expect(console.warn).toHaveBeenCalledTimes(1);
    agent.failure = undefined;
    clock.now = 60_000;
    await desk.round();
    expect(messages).toHaveLength(1);
    agent.failure = { on: 'panes', as: { kind: 'not-running' } };
    await desk.round();
    expect(console.warn).toHaveBeenCalledTimes(2);
  });

  it('writes nothing of a screen or an answer to the log', async () => {
    const { desk, clock, tell } = deskThatAsks(QUESTION);
    await desk.round();
    clock.now = 60_000;
    await desk.round();
    await tell('a secret');
    const logged = [console.info, console.warn, console.error].flatMap((log) =>
      vi.mocked(log).mock.calls.flat(),
    );
    expect(logged).toEqual([
      '[tmux] Told that pane %1 asks',
      '[tmux] An answer for pane %1: answered',
    ]);
  });
});
