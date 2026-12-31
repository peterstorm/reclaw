// ─── Power Desk ───────────────────────────────────────────────────────────────
//
// Runs the native `/power` Telegram command: shows the workstation's draw, boots it
// by closing or cycling its Shelly plug, and shuts it down over SSH before opening
// the relay. Every choice lives in src/core/workstation-power.ts (ADR 0037).

import { errorMessage } from '../core/error-message.js';
import {
  type OffConfirmReason,
  type OffPlan,
  type OnPlan,
  type PlugReading,
  type WorkstationPowerPort,
  assertNever,
  decideOff,
  formatBootResult,
  formatConfirmPrompt,
  formatShutdownResult,
  formatStatusMessage,
  machineState,
  parsePowerCommand,
  parsePowerPress,
  planOff,
  planOn,
  powerCallbackData,
} from '../core/workstation-power.js';
import type { InlineButton, TelegramSender } from '../infra/telegram-send.js';
import type { ButtonPressHandler } from '../infra/telegram.js';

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
  readonly newToken: () => string;
  /** Optional timing overrides for tests (defaults match scripts/workstation-power.ts). */
  readonly timings?: Readonly<{
    readonly cycleOffMs?: number;
    readonly bootWaitMs?: number;
    readonly poweroffWaitMs?: number;
    readonly pollMs?: number;
    readonly confirmTtlMs?: number;
  }>;
}>;

export type PowerDesk = Readonly<{
  readonly handle: (chatId: number, text: string) => Promise<void>;
  readonly press: ButtonPressHandler;
}>;

/** Nothing sent by the plug is markup, and no link on it is fetched for a preview. */
const PLAIN = { plain: true, noPreview: true } as const;

const MAX_PENDING = 32;

type PendingConfirmation = Readonly<{
  readonly chatId: number;
  readonly force: boolean;
  readonly expiresAt: number;
}>;

type RunningOnPlan = Exclude<OnPlan, { readonly kind: 'already-running' }>;
type RunningOffPlan = Exclude<OffPlan, { readonly kind: 'already-off' }>;

const ackOf = (plan: RunningOffPlan): string =>
  plan.kind === 'hard-cut' ? 'Cutting workstation power…' : 'Shutting down workstation…';

/** Logs one failed power operation and returns the line the chat is told. */
const failureOf = (what: 'check' | 'on' | 'off', thrown: unknown): string => {
  const message = errorMessage(thrown);
  console.error(`[power] power ${what} failed: ${message}`);
  return `Workstation power ${what} failed: ${message}`;
};

export function createPowerDesk(deps: PowerDeskDeps): PowerDesk {
  const { power, telegram, chatIds } = deps;
  const timings = {
    cycleOffMs: deps.timings?.cycleOffMs ?? 10_000,
    bootWaitMs: deps.timings?.bootWaitMs ?? 120_000,
    poweroffWaitMs: deps.timings?.poweroffWaitMs ?? 180_000,
    pollMs: deps.timings?.pollMs ?? 3_000,
    confirmTtlMs: deps.timings?.confirmTtlMs ?? 300_000,
  } as const;

  /** Private chats only: a power command or button is answered nowhere else. */
  const isPrivate = (chatId: number): boolean => chatIds.includes(chatId);

  const say = (chatId: number, text: string, buttons?: readonly InlineButton[]): Promise<number> =>
    buttons === undefined
      ? telegram.sendMessage(chatId, text, PLAIN)
      : telegram.sendMessage(chatId, text, { ...PLAIN, buttons });

  /** Sends a detached failure; a Telegram failure is logged, never left unhandled. */
  const sendFailure = async (chatId: number, text: string): Promise<void> => {
    try {
      await say(chatId, text);
    } catch (thrown) {
      console.error(`[power] could not tell chat ${chatId}: ${errorMessage(thrown)}`);
    }
  };

  // ─── Pending confirmations ──────────────────────────────────────────────────

  const pending = new Map<string, PendingConfirmation>();

  const pruneExpired = (now: number): void => {
    for (const [token, entry] of pending) {
      if (entry.expiresAt <= now) pending.delete(token);
    }
  };

  /** Stores one confirmation token, bounded to the newest 32 live ones. */
  const remember = (chatId: number, force: boolean): string => {
    const now = power.now();
    pruneExpired(now);
    const token = deps.newToken();
    pending.delete(token);
    pending.set(token, { chatId, force, expiresAt: now + timings.confirmTtlMs });
    for (const oldest of pending.keys()) {
      if (pending.size <= MAX_PENDING) break;
      pending.delete(oldest);
    }
    return token;
  };

  const entryFor = (token: string): PendingConfirmation | undefined => {
    pruneExpired(power.now());
    return pending.get(token);
  };

  const confirmButton = (token: string, force: boolean): InlineButton => ({
    text: force ? '⚡ Force cut power' : '⚡ Shut down anyway',
    callbackData: powerCallbackData({ kind: 'confirm', token }),
  });

  const cancelButton = (token: string): InlineButton => ({
    text: 'Cancel',
    callbackData: powerCallbackData({ kind: 'cancel', token }),
  });

  const askConfirmation = async (
    chatId: number,
    reason: OffConfirmReason,
    watts: number,
    force: boolean,
  ): Promise<void> => {
    const token = remember(chatId, force);
    await say(chatId, formatConfirmPrompt(reason, watts), [
      confirmButton(token, force),
      cancelButton(token),
    ]);
  };

  // ─── One power change at a time ─────────────────────────────────────────────

  let inFlight = false;

  const waitFor = async (
    holds: (reading: PlugReading) => boolean,
    timeoutMs: number,
  ): Promise<{ readonly met: boolean; readonly reading: PlugReading }> => {
    const deadline = power.now() + timeoutMs;
    let reading = await power.readPlug();
    while (!holds(reading) && power.now() < deadline) {
      await power.sleep(timings.pollMs);
      reading = await power.readPlug();
    }
    return { met: holds(reading), reading };
  };

  // ─── Status ─────────────────────────────────────────────────────────────────

  const showStatus = async (chatId: number): Promise<void> => {
    try {
      const [reading, ping] = await Promise.all([power.readPlug(), power.pingable()]);
      await say(chatId, formatStatusMessage(reading, ping));
    } catch (thrown) {
      await say(chatId, failureOf('check', thrown));
    }
  };

  // ─── On ─────────────────────────────────────────────────────────────────────

  const runOnDetached = async (chatId: number, plan: RunningOnPlan): Promise<void> => {
    try {
      switch (plan.kind) {
        case 'close-relay':
          await power.setRelay(true);
          break;
        case 'cycle-relay':
          await power.setRelay(false);
          await power.sleep(timings.cycleOffMs);
          await power.setRelay(true);
          break;
        default:
          return assertNever(plan);
      }
      const { met, reading } = await waitFor(
        (one) => machineState(one) === 'running',
        timings.bootWaitMs,
      );
      const ping = met ? await power.pingable() : false;
      await say(
        chatId,
        formatBootResult(met, reading, ping, Math.round(timings.bootWaitMs / 1000)),
      );
    } catch (thrown) {
      await sendFailure(chatId, failureOf('on', thrown));
    } finally {
      inFlight = false;
    }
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
        await say(chatId, `Already running (${plan.watts.toFixed(0)} W). Nothing to do.`);
        return;
      }
      inFlight = true;
      const ack =
        plan.kind === 'close-relay'
          ? 'Closing relay; booting workstation…'
          : 'Machine is in standby; cycling AC to boot workstation…';
      try {
        await say(chatId, ack);
      } catch (thrown) {
        inFlight = false;
        throw thrown;
      }
      void runOnDetached(chatId, plan);
    } catch (thrown) {
      await say(chatId, failureOf('on', thrown));
    }
  };

  // ─── Off ────────────────────────────────────────────────────────────────────

  const runOffDetached = async (
    chatId: number,
    plan: RunningOffPlan,
    shouldSsh: boolean,
  ): Promise<void> => {
    try {
      if (plan.kind === 'hard-cut') {
        await power.setRelay(false);
        await say(chatId, 'Relay opened (hard power loss).');
        return;
      }
      if (shouldSsh) {
        try {
          await power.sshPoweroff();
        } catch {
          // unread-failure: ssh exits non-zero when the connection drops during poweroff; the draw is the proof
        }
      }
      const { met, reading } = await waitFor(
        (one) => machineState(one) === 'standby',
        timings.poweroffWaitMs,
      );
      const waitSeconds = Math.round(timings.poweroffWaitMs / 1000);
      if (met) {
        await power.setRelay(false);
        await say(chatId, formatShutdownResult(true, reading, waitSeconds));
        return;
      }
      const token = remember(chatId, true);
      await say(chatId, formatShutdownResult(false, reading, waitSeconds), [
        confirmButton(token, true),
        cancelButton(token),
      ]);
    } catch (thrown) {
      await sendFailure(chatId, failureOf('off', thrown));
    } finally {
      inFlight = false;
    }
  };

  /** Claims the lock, sends the acknowledgement, then runs the off change detached. */
  const beginOff = async (
    chatId: number,
    plan: RunningOffPlan,
    shouldSsh: boolean,
  ): Promise<string> => {
    inFlight = true;
    const ack = ackOf(plan);
    try {
      await say(chatId, ack);
    } catch (thrown) {
      inFlight = false;
      throw thrown;
    }
    void runOffDetached(chatId, plan, shouldSsh);
    return ack;
  };

  const shutdown = async (chatId: number, force: boolean): Promise<void> => {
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
      const decision = decideOff(reading, force, false);
      if (decision.kind === 'confirm') {
        await askConfirmation(chatId, decision.reason, decision.watts, force);
        return;
      }
      const plan = decision.plan;
      switch (plan.kind) {
        case 'already-off':
          await say(chatId, 'Already off (relay open).');
          return;
        case 'graceful':
        case 'hard-cut':
          await beginOff(chatId, plan, machineState(reading) === 'running');
          return;
        default:
          return assertNever(plan);
      }
    } catch (thrown) {
      await say(chatId, failureOf('off', thrown));
    }
  };

  // ─── Buttons ────────────────────────────────────────────────────────────────

  const press: ButtonPressHandler = async (chatId, data) => {
    const parsed = parsePowerPress(data);
    if (parsed === null) return undefined;
    if (!isPrivate(chatId)) return POWER_ONLY_IN_PRIVATE;
    const entry = entryFor(parsed.token);
    if (entry === undefined || entry.chatId !== chatId) return POWER_CONFIRM_EXPIRED;
    pending.delete(parsed.token);
    if (parsed.kind === 'cancel') return POWER_CANCELLED;
    if (inFlight) return POWER_BUSY;
    try {
      const reading = await power.readPlug();
      if (inFlight) return POWER_BUSY;
      const plan = planOff(reading, entry.force);
      switch (plan.kind) {
        case 'already-off':
          return 'Already off (relay open).';
        case 'graceful':
        case 'hard-cut': {
          const ack = await beginOff(chatId, plan, machineState(reading) === 'running');
          return ack;
        }
        default:
          return assertNever(plan);
      }
    } catch (thrown) {
      return failureOf('off', thrown);
    }
  };

  // ─── Commands ───────────────────────────────────────────────────────────────

  const handle = async (chatId: number, text: string): Promise<void> => {
    if (!isPrivate(chatId)) {
      await say(chatId, POWER_ONLY_IN_PRIVATE);
      return;
    }
    const parsed = parsePowerCommand(text);
    if (!parsed.ok) {
      await say(chatId, parsed.error);
      return;
    }
    const command = parsed.value;
    switch (command.kind) {
      case 'status':
        await showStatus(chatId);
        return;
      case 'on':
        await boot(chatId);
        return;
      case 'off':
        await shutdown(chatId, command.force);
        return;
      default:
        return assertNever(command);
    }
  };

  return { handle, press };
}
