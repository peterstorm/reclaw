// ─── Power Desk ───────────────────────────────────────────────────────────────
//
// Runs the native `/power` Telegram command: shows the workstation's draw, boots it
// by closing or cycling its Shelly plug, and shuts it down over SSH before opening
// the relay. Every choice lives in src/core/workstation-power.ts and the hardware
// choreography in src/orchestration/workstation-power.ts (ADR 0037).

import { errorMessage } from '../core/error-message.js';
import { type Result, assertNever } from '../core/types.js';
import {
  ALREADY_OFF_MESSAGE,
  NO_SCHEDULE_MESSAGE,
  type OffConfirmReason,
  type OffDecision,
  type OffPlan,
  type OnPlan,
  POWER_USAGE,
  type PlugReading,
  type PowerCommand,
  type PowerCommandError,
  type PowerToken,
  SCHEDULE_CANCELLED_MESSAGE,
  type WorkstationPowerPort,
  decideOff,
  decideScheduledOff,
  formatAlreadyRunning,
  formatBootResult,
  formatConfirmPrompt,
  formatScheduledOff,
  formatShutdownResult,
  formatStatusMessage,
  parsePowerPress,
  planOff,
  planOn,
  powerCallbackData,
} from '../core/workstation-power.js';
import type { InlineButton, TelegramSender } from '../infra/telegram-send.js';
import type { ButtonPressHandler } from '../infra/telegram.js';
import {
  type PowerClock,
  type PowerTimings,
  executeOff,
  executeOn,
  powerTimings,
} from './workstation-power.js';

export const POWER_ONLY_IN_PRIVATE =
  'Workstation power is controlled only in your own chat with me.';
export const POWER_BUSY = 'A workstation power change is already in progress.';
export const POWER_CONFIRM_EXPIRED = 'That confirmation has expired or was already used.';
export const POWER_CANCELLED = 'Cancelled.';

export type PowerDeskDeps = Readonly<{
  readonly power: WorkstationPowerPort;
  readonly telegram: Pick<TelegramSender, 'sendMessage'>;
  /** Authorized private chat IDs. Power commands and buttons work in no other chat. */
  readonly chatIds: readonly number[];
  readonly newToken: () => PowerToken;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** Runs `fire` once after `ms`; returns a function that cancels it. Defaults to an unref'd setTimeout. */
  readonly setTimer?: (fire: () => void, ms: number) => () => void;
  /**
   * Optional timing overrides for tests. Hardware timings match DEFAULT_POWER_TIMINGS
   * (shared with scripts/workstation-power.ts); confirmTtlMs defaults to 5 minutes per
   * ADR 0037. Every override must be a finite number greater than 0.
   */
  readonly timings?: Partial<PowerTimings & { readonly confirmTtlMs: number }>;
}>;

export type PowerDesk = Readonly<{
  readonly handle: (
    chatId: number,
    request: Result<PowerCommand, PowerCommandError>,
  ) => Promise<void>;
  readonly press: ButtonPressHandler;
}>;

/** Disable markup parsing and link previews for all replies (plug data and error text are plain text). */
const PLAIN = { plain: true, noPreview: true } as const;

const defaultSetTimer = (fire: () => void, ms: number): (() => void) => {
  const handle = setTimeout(fire, ms);
  handle.unref();
  return () => clearTimeout(handle);
};

const MAX_PENDING = 32;
const CONFIRM_TTL_MS = 300_000;
const PLUG_READ_FAILED = 'Could not read the plug. See the message.';
const START_FAILED = 'Could not send acknowledgement; nothing was changed.';

const forceForReason = (reason: OffConfirmReason): boolean => {
  switch (reason) {
    case 'hard-cut':
      return true;
    case 'high-draw':
      return false;
    default:
      return assertNever(reason);
  }
};

type PendingConfirmation = Readonly<{
  readonly chatId: number;
  readonly reason: OffConfirmReason;
  readonly expiresAt: number;
}>;

type RunningOnPlan = Exclude<OnPlan, { readonly kind: 'already-running' }>;
type RunningOffPlan = Exclude<OffPlan, { readonly kind: 'already-off' }>;

type DetachedResult =
  | { readonly kind: 'notice'; readonly text: string }
  | { readonly kind: 'confirm'; readonly text: string; readonly reason: OffConfirmReason };

const ackOf = (plan: RunningOffPlan): string =>
  plan.kind === 'hard-cut' ? 'Cutting workstation power…' : 'Shutting down workstation…';

/** Logs one failed power operation and returns the line the chat is told. */
const failureOf = (what: 'check' | 'on' | 'off', thrown: unknown): string => {
  const message = errorMessage(thrown);
  console.error(`[power] power ${what} failed: ${message}`);
  return `Workstation power ${what} failed: ${message}`;
};

/** Validate one timing override; a zero, negative, NaN or infinite value is a bug. */
const checkedTiming = (name: string, override: number | undefined, fallback: number): number => {
  if (override === undefined) return fallback;
  if (!Number.isFinite(override) || override <= 0) {
    throw new RangeError(
      `Power timing ${name} must be a finite number greater than 0, got ${String(override)}`,
    );
  }
  return override;
};

export function createPowerDesk(deps: PowerDeskDeps): PowerDesk {
  const { power, telegram, chatIds } = deps;
  const timings: PowerTimings & { readonly confirmTtlMs: number } = {
    ...powerTimings(deps.timings),
    confirmTtlMs: checkedTiming('confirmTtlMs', deps.timings?.confirmTtlMs, CONFIRM_TTL_MS),
  };
  const clock: PowerClock = { sleep: deps.sleep, now: deps.now };

  /** Private chats only: a power command or button is answered nowhere else. */
  const isPrivate = (chatId: number): boolean => chatIds.includes(chatId);

  const say = (chatId: number, text: string, buttons?: readonly InlineButton[]): Promise<number> =>
    buttons === undefined
      ? telegram.sendMessage(chatId, text, PLAIN)
      : telegram.sendMessage(chatId, text, { ...PLAIN, buttons });

  /** Sends a failure message; a Telegram send error is logged, never left unhandled. */
  const sendFailure = async (chatId: number, text: string): Promise<void> => {
    try {
      await say(chatId, text);
    } catch (thrown) {
      console.error(`[power] could not tell chat ${chatId}: ${errorMessage(thrown)}`);
    }
  };

  // ─── Pending confirmations ──────────────────────────────────────────────────

  const pending = new Map<PowerToken, PendingConfirmation>();

  const pruneExpired = (now: number): void => {
    for (const [token, entry] of pending) {
      if (entry.expiresAt <= now) pending.delete(token);
    }
  };

  /** Stores one confirmation token, bounded to the newest 32 live ones. */
  const remember = (chatId: number, reason: OffConfirmReason): PowerToken => {
    const now = deps.now();
    pruneExpired(now);
    const token = deps.newToken();
    pending.delete(token);
    pending.set(token, { chatId, reason, expiresAt: now + timings.confirmTtlMs });
    for (const oldest of pending.keys()) {
      if (pending.size <= MAX_PENDING) break;
      pending.delete(oldest);
    }
    return token;
  };

  const entryFor = (token: PowerToken): PendingConfirmation | undefined => {
    pruneExpired(deps.now());
    return pending.get(token);
  };

  const confirmButton = (token: PowerToken, reason: OffConfirmReason): InlineButton => ({
    text: reason === 'hard-cut' ? '⚡ Force cut power' : '⚡ Shut down anyway',
    callbackData: powerCallbackData({ kind: 'confirm', token }),
  });

  const cancelButton = (token: PowerToken): InlineButton => ({
    text: 'Cancel',
    callbackData: powerCallbackData({ kind: 'cancel', token }),
  });

  /** Records the token and sends a confirmation prompt; shared by both off confirmations. */
  const sendConfirmation = async (
    chatId: number,
    text: string,
    reason: OffConfirmReason,
  ): Promise<void> => {
    const token = remember(chatId, reason);
    await say(chatId, text, [confirmButton(token, reason), cancelButton(token)]);
  };

  /** Delivers a detached change's outcome outside its hardware try; send failures are logged. */
  const sendNotice = async (chatId: number, result: DetachedResult): Promise<void> => {
    try {
      switch (result.kind) {
        case 'notice':
          await say(chatId, result.text);
          return;
        case 'confirm':
          await sendConfirmation(chatId, result.text, result.reason);
          return;
        default:
          return assertNever(result);
      }
    } catch (thrown) {
      console.error(`[power] could not deliver result to chat ${chatId}: ${errorMessage(thrown)}`);
    }
  };

  // ─── One power change at a time ─────────────────────────────────────────────

  let inFlight = false;

  /**
   * Claims the lock, sends the acknowledgement (rolling the lock back on failure), then
   * runs the hardware change detached. Hardware failures go to sendFailure; the final
   * notice is delivered outside that try so a Telegram failure cannot look like one.
   */
  const startDetached = async (
    chatId: number,
    what: 'on' | 'off',
    ack: string,
    task: () => Promise<DetachedResult>,
  ): Promise<string> => {
    inFlight = true;
    try {
      await say(chatId, ack);
    } catch (thrown) {
      inFlight = false;
      throw thrown;
    }
    void (async () => {
      try {
        let result: DetachedResult;
        try {
          result = await task();
        } catch (thrown) {
          await sendFailure(chatId, failureOf(what, thrown));
          return;
        }
        await sendNotice(chatId, result);
      } finally {
        inFlight = false;
      }
    })();
    return ack;
  };

  // ─── Status ─────────────────────────────────────────────────────────────────

  const showStatus = async (chatId: number): Promise<void> => {
    let text: string;
    try {
      const [reading, ping] = await Promise.all([power.readPlug(), power.pingable()]);
      text = formatStatusMessage(reading, ping);
    } catch (thrown) {
      await sendFailure(chatId, failureOf('check', thrown));
      return;
    }
    await sendNotice(chatId, { kind: 'notice', text });
  };

  // ─── On ─────────────────────────────────────────────────────────────────────

  const runOnDetached = async (plan: RunningOnPlan): Promise<DetachedResult> => {
    const outcome = await executeOn(power, plan, timings, clock);
    return { kind: 'notice', text: formatBootResult(outcome) };
  };

  const boot = async (chatId: number): Promise<void> => {
    if (inFlight) {
      await say(chatId, POWER_BUSY);
      return;
    }
    try {
      const reading = await power.readPlug();
      if (inFlight) {
        await say(chatId, POWER_BUSY);
        return;
      }
      const plan = planOn(reading);
      if (plan.kind === 'already-running') {
        await say(chatId, formatAlreadyRunning(plan.watts));
        return;
      }
      const ack =
        plan.kind === 'close-relay'
          ? 'Closing relay; booting workstation…'
          : 'Machine is in standby; cycling AC to boot workstation…';
      await startDetached(chatId, 'on', ack, () => runOnDetached(plan));
    } catch (thrown) {
      await sendFailure(chatId, failureOf('on', thrown));
    }
  };

  // ─── Off ────────────────────────────────────────────────────────────────────

  const runOffDetached = async (plan: RunningOffPlan): Promise<DetachedResult> => {
    const outcome = await executeOff(power, plan, timings, clock);
    switch (outcome.kind) {
      case 'already-de-energised':
      case 'off':
      case 'relay-opened':
      case 'hard-cut':
        return { kind: 'notice', text: formatShutdownResult(outcome) };
      case 'timed-out':
        return {
          kind: 'confirm',
          text: formatShutdownResult(outcome),
          reason: 'hard-cut',
        };
      default:
        return assertNever(outcome);
    }
  };

  const shutdown = async (
    chatId: number,
    decide: (reading: PlugReading) => OffDecision,
  ): Promise<void> => {
    if (inFlight) {
      await say(chatId, POWER_BUSY);
      return;
    }
    try {
      const reading = await power.readPlug();
      if (inFlight) {
        await say(chatId, POWER_BUSY);
        return;
      }
      const decision = decide(reading);
      if (decision.kind === 'confirm') {
        await sendConfirmation(
          chatId,
          formatConfirmPrompt(decision.reason, decision.watts),
          decision.reason,
        );
        return;
      }
      const plan = decision.plan;
      switch (plan.kind) {
        case 'already-off':
          await say(chatId, ALREADY_OFF_MESSAGE);
          return;
        case 'open-relay':
        case 'graceful':
          await startDetached(chatId, 'off', ackOf(plan), () => runOffDetached(plan));
          return;
        default:
          return assertNever(plan);
      }
    } catch (thrown) {
      await sendFailure(chatId, failureOf('off', thrown));
    }
  };

  // ─── Scheduled off ──────────────────────────────────────────────────────────
  //
  // One pending shutdown at a time, held in memory (a reclaw restart drops it). When it
  // fires it runs the graceful `off`; a busy machine asks first unless the schedule is forced.

  const setTimer = deps.setTimer ?? defaultSetTimer;
  let scheduled:
    | { readonly fireAt: number; readonly force: boolean; readonly cancel: () => void }
    | undefined;

  const scheduleOff = async (chatId: number, delayMs: number, force: boolean): Promise<void> => {
    scheduled?.cancel();
    const fireAt = deps.now() + delayMs;
    const cancel = setTimer(() => {
      scheduled = undefined;
      shutdown(chatId, (reading) => decideScheduledOff(reading, force)).catch((thrown: unknown) => {
        console.error(`[power] scheduled off failed: ${errorMessage(thrown)}`);
      });
    }, delayMs);
    scheduled = { fireAt, force, cancel };
    await say(chatId, formatScheduledOff(fireAt, deps.now(), force));
  };

  const showSchedule = async (chatId: number): Promise<void> => {
    const text =
      scheduled === undefined
        ? NO_SCHEDULE_MESSAGE
        : formatScheduledOff(scheduled.fireAt, deps.now(), scheduled.force);
    await say(chatId, text);
  };

  const cancelSchedule = async (chatId: number): Promise<void> => {
    if (scheduled === undefined) {
      await say(chatId, NO_SCHEDULE_MESSAGE);
      return;
    }
    scheduled.cancel();
    scheduled = undefined;
    await say(chatId, SCHEDULE_CANCELLED_MESSAGE);
  };

  // ─── Buttons ────────────────────────────────────────────────────────────────

  const press: ButtonPressHandler = async (chatId, data) => {
    const parsed = parsePowerPress(data);
    if (parsed === null) return undefined;
    if (!isPrivate(chatId)) return POWER_ONLY_IN_PRIVATE;
    const entry = entryFor(parsed.token);
    if (entry === undefined || entry.chatId !== chatId) return POWER_CONFIRM_EXPIRED;
    if (parsed.kind === 'cancel') {
      pending.delete(parsed.token);
      return POWER_CANCELLED;
    }
    if (inFlight) return POWER_BUSY;
    // Consume synchronously before the await so a double-tap cannot run the confirmation twice.
    pending.delete(parsed.token);
    let reading: PlugReading;
    try {
      reading = await power.readPlug();
    } catch (thrown) {
      await sendFailure(chatId, failureOf('off', thrown));
      return PLUG_READ_FAILED;
    }
    if (inFlight) return POWER_BUSY;
    const plan = planOff(reading, forceForReason(entry.reason));
    if (plan.kind === 'already-off') return ALREADY_OFF_MESSAGE;
    try {
      return await startDetached(chatId, 'off', ackOf(plan), () => runOffDetached(plan));
    } catch (thrown) {
      console.error(
        `[power] could not send confirmation ack to chat ${chatId}: ${errorMessage(thrown)}`,
      );
      return START_FAILED;
    }
  };

  // ─── Commands ───────────────────────────────────────────────────────────────

  const handle = async (
    chatId: number,
    request: Result<PowerCommand, PowerCommandError>,
  ): Promise<void> => {
    if (!isPrivate(chatId)) {
      await say(chatId, POWER_ONLY_IN_PRIVATE);
      return;
    }
    if (!request.ok) {
      const reason = request.error.kind === 'invalid-schedule' ? `${request.error.reason}\n` : '';
      await say(chatId, `${reason}${POWER_USAGE}`);
      return;
    }
    const command = request.value;
    switch (command.kind) {
      case 'status':
        await showStatus(chatId);
        return;
      case 'on':
        await boot(chatId);
        return;
      case 'off':
        await shutdown(chatId, (reading) => decideOff(reading, command.force));
        return;
      case 'schedule-off':
        await scheduleOff(chatId, command.delayMs, command.force);
        return;
      case 'schedule-show':
        await showSchedule(chatId);
        return;
      case 'schedule-cancel':
        await cancelSchedule(chatId);
        return;
      default:
        return assertNever(command);
    }
  };

  return { handle, press };
}
