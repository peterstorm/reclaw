import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ListedPurchase, Receipt, Store, StoreError } from '../core/groceries.js';
import { isoDateSchema } from '../core/iso-date.js';
import { err, ok } from '../core/types.js';
import { openGroceryLedger } from '../infra/grocery-ledger.js';
import {
  type GroceryPorts,
  logInAndSync,
  runScheduledGrocerySync,
  syncStore,
} from './grocery-sync.js';

// The ledger is the real one, in memory: its SQL is half of what "reading twice" means.

const purchase = (id: string, date: string): ListedPurchase => ({
  id,
  date: isoDateSchema.parse(date),
  hundredths: 10_000,
  charged: true,
  linesAt: id,
});

const setUp = (loggedIn: readonly Store[] = ['nemlig']) => {
  const store = {
    purchases: [purchase('new', '2026-12-28'), purchase('old', '2026-10-01')],
    price: 5000,
    failing: new Map<string, StoreError>(),
    read: [] as string[],
    connectedWith: [] as string[],
    crashing: false,
  };
  const ledger = openGroceryLedger(':memory:');
  for (const store of loggedIn) ledger.saveLogin(store, 'session 1');
  const ports: GroceryPorts = {
    ledger,
    now: () => new Date('2026-12-30T05:50:00Z'),
    connect: (name, session, renewed) => {
      store.connectedWith.push(`${name} ${session}`);
      return {
        purchases: async () => {
          renewed('session 2');
          const failure = store.failing.get('list') ?? store.failing.get(name);
          return failure === undefined ? ok(store.purchases) : err(failure);
        },
        receipt: async ({ id, date, hundredths }) => {
          if (store.crashing) throw new Error('crash');
          store.read.push(id);
          const failure = store.failing.get(id);
          if (failure !== undefined) return err(failure);
          const line = {
            productId: '100',
            name: 'Test Coffee',
            description: '450 g',
            group: 'Drinks',
            quantity: 0.5,
            hundredths: store.price,
          };
          const receipt: Receipt = { store: name, id, date, hundredths, lines: [line] };
          return ok(receipt);
        },
      };
    },
  };
  const stored = () => ledger.receipts();
  return { store, ledger, ports, stored };
};

describe('syncStore', () => {
  it('stores every receipt, oldest first in answers, and the renewed session', async () => {
    const { store, ledger, ports, stored } = setUp();
    expect(await syncStore(ports, 'nemlig')).toEqual({ ok: true, value: { added: 2, reread: 0 } });
    expect(stored()).toEqual([
      {
        store: 'nemlig',
        id: 'old',
        date: '2026-10-01',
        hundredths: 10_000,
        lines: [
          {
            productId: '100',
            name: 'Test Coffee',
            description: '450 g',
            group: 'Drinks',
            quantity: 0.5,
            hundredths: 5000,
          },
        ],
      },
      expect.objectContaining({ id: 'new' }),
    ]);
    expect(store.connectedWith).toEqual(['nemlig session 1']);
    expect(ledger.login('nemlig')).toEqual({ kind: 'active', session: 'session 2' });
    const [from, to] = [isoDateSchema.parse('2026-10-02'), isoDateSchema.parse('2026-12-28')];
    expect(ledger.receipts({ from, to }).map(({ id }) => id)).toEqual(['new']);
  });

  it('reads only a recent receipt again, and replaces it', async () => {
    const { store, ports, stored } = setUp();
    await syncStore(ports, 'nemlig');
    store.read = [];
    store.price = 4000;
    expect(await syncStore(ports, 'nemlig')).toEqual({ ok: true, value: { added: 0, reread: 1 } });
    expect(store.read).toEqual(['new']);
    expect(stored().map(({ id, lines }) => [id, lines.map((l) => l.hundredths)])).toEqual([
      ['old', [5000]],
      ['new', [4000]],
    ]);
  });

  it('goes on where a failed sync stopped', async () => {
    const { store, ledger, ports, stored } = setUp();
    store.failing.set('old', { kind: 'refused', status: 503 });
    expect(await syncStore(ports, 'nemlig')).toEqual({
      ok: false,
      error: { kind: 'refused', status: 503 },
    });
    expect(stored().map(({ id }) => id)).toEqual(['new']);
    // The first session is used up: losing the second would cost the user a login.
    expect(ledger.login('nemlig')).toEqual({ kind: 'active', session: 'session 2' });
    store.failing.clear();
    await syncStore(ports, 'nemlig');
    expect(stored().map(({ id }) => id)).toEqual(['old', 'new']);
  });

  it('reads the others when one receipt cannot be understood, and reports that one', async () => {
    const { store, ledger, ports, stored } = setUp();
    const odd = { kind: 'unreadable', what: 'receipt new', issues: ['no total'] } as const;
    store.failing.set('new', odd);
    expect(await syncStore(ports, 'nemlig')).toEqual({ ok: false, error: odd });
    expect(stored().map(({ id }) => id)).toEqual(['old']);
    expect(ledger.login('nemlig').kind).toBe('active');
    store.failing.clear();
    expect(await syncStore(ports, 'nemlig')).toMatchObject({ value: { added: 1 } });
  });

  it.each(['list', 'new'])('forgets the session when the login ended at %s', async (step) => {
    const { store, ledger, ports } = setUp();
    store.failing.set(step, { kind: 'login-ended' });
    await syncStore(ports, 'nemlig');
    expect(ledger.login('nemlig')).toEqual({ kind: 'ended', at: '2026-12-30T05:50:00.000Z' });
    // A new login starts over.
    ledger.saveLogin('nemlig', 'session 3');
    expect(ledger.login('nemlig')).toEqual({ kind: 'active', session: 'session 3' });
  });
});

describe('the scheduled run', () => {
  it('is silent before the first login, and asks the store nothing', async () => {
    const { store, ports } = setUp([]);
    expect(await runScheduledGrocerySync(ports)).toEqual({ kind: 'silent' });
    expect(store.connectedWith).toEqual([]);
  });

  it('is silent when all went well', async () => {
    const { ports, stored } = setUp();
    expect(await runScheduledGrocerySync(ports)).toEqual({ kind: 'silent' });
    expect(stored()).toHaveLength(2);
  });

  it('says on the day it ended that the login has ended, also in a retry', async () => {
    const { store, ports } = setUp();
    store.failing.set('list', { kind: 'login-ended' });
    const report = {
      kind: 'message',
      text: expect.stringMatching(/^🛒 nemlig\.com needs a login\.[^\n]*$/),
    };
    expect(await runScheduledGrocerySync(ports)).toEqual(report);
    expect(await runScheduledGrocerySync(ports)).toEqual(report);
    const tomorrow = { ...ports, now: () => new Date('2026-12-31T05:50:00Z') };
    expect(await runScheduledGrocerySync(tomorrow)).toEqual({ kind: 'silent' });
  });

  it('does not lose the report of an ended login when a later store crashes', async () => {
    const { store, ports } = setUp(['nemlig', 'netto']);
    store.failing.set('nemlig', { kind: 'login-ended' });
    store.crashing = true;
    await expect(runScheduledGrocerySync(ports)).rejects.toThrow('crash');
    store.crashing = false;
    expect(await runScheduledGrocerySync(ports)).toEqual({
      kind: 'message',
      text: expect.stringContaining('nemlig.com needs a login.'),
    });
  });

  it('throws on a failure that a retry may mend', async () => {
    const { store, ports } = setUp();
    store.failing.set('list', { kind: 'unreachable', message: 'no route' });
    await expect(runScheduledGrocerySync(ports)).rejects.toThrow('no route');
  });

  it('reads every store that is logged in, also after one that fails', async () => {
    const { store, ports, stored } = setUp(['nemlig', 'netto']);
    store.failing.set('nemlig', { kind: 'refused', status: 503 });
    await expect(runScheduledGrocerySync(ports)).rejects.toThrow('nemlig.com answered HTTP 503');
    expect(stored().map((receipt) => receipt.store)).toEqual(['netto', 'netto']);
  });

  it('reports an ended login even when another store fails, since a retry would not', async () => {
    const { store, ports } = setUp(['nemlig', 'netto']);
    store.failing.set('nemlig', { kind: 'login-ended' });
    store.failing.set('netto', { kind: 'refused', status: 503 });
    const outcome = await runScheduledGrocerySync(ports);
    expect(outcome).toEqual({
      kind: 'message',
      text: expect.stringMatching(/nemlig\.com needs a login.*\nNetto answered HTTP 503/),
    });
  });
});

/** A ledger file in a folder of its own. */
const withLedgerFile = async (use: (path: string) => void | Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), 'groceries-'));
  try {
    await use(join(dir, 'state/groceries.sqlite'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

it('syncs one at a time, since two would use up the same session', () =>
  withLedgerFile(async (path) => {
    const { ports, store } = setUp();
    const ledger = openGroceryLedger(path);
    ledger.saveLogin('netto', 'session 1');
    const other = openGroceryLedger(path);
    const release = other.claimSync();
    expect(release).not.toBeNull();
    expect(await syncStore({ ...ports, ledger }, 'netto')).toEqual({
      ok: false,
      error: { kind: 'busy' },
    });
    expect(store.connectedWith).toEqual([]);

    release?.();
    expect(await syncStore({ ...ports, ledger }, 'netto')).toMatchObject({ ok: true });
    // It gave its own place back.
    expect(await syncStore({ ...ports, ledger: other }, 'netto')).toMatchObject({ ok: true });
    ledger.close();
    other.close();
  }));

it('gives its place back when a sync crashes', () =>
  withLedgerFile(async (path) => {
    const { ports, store } = setUp();
    const ledger = openGroceryLedger(path);
    ledger.saveLogin('netto', 'session 1');
    store.crashing = true;
    await expect(syncStore({ ...ports, ledger }, 'netto')).rejects.toThrow('crash');
    store.crashing = false;
    expect(await syncStore({ ...ports, ledger }, 'netto')).toMatchObject({ ok: true });
    ledger.close();
  }));

describe('a login', () => {
  it('is kept, and read with at once, while no sync can come between', () =>
    withLedgerFile(async (path) => {
      const { ports, store } = setUp();
      const ledger = openGroceryLedger(path);
      const own = { ...ports, ledger };
      const synced = await logInAndSync(own, 'netto', async () => {
        expect(await syncStore(own, 'netto')).toEqual({ ok: false, error: { kind: 'busy' } });
        return ok('new session');
      });
      expect(synced).toEqual({ ok: true, value: { added: 2, reread: 0 } });
      expect(store.connectedWith).toEqual(['netto new session']);
      ledger.close();
    }));

  it('that fails changes nothing', async () => {
    const { ledger, ports, store } = setUp();
    const wrong = err({ kind: 'wrong-login' } as const);
    expect(await logInAndSync(ports, 'nemlig', async () => wrong)).toEqual(wrong);
    expect(ledger.login('nemlig')).toEqual({ kind: 'active', session: 'session 1' });
    expect(store.connectedWith).toEqual([]);
  });
});

it('keeps the stored receipt whole when a new version of it cannot be saved', async () => {
  const { ledger, ports, stored } = setUp();
  await syncStore(ports, 'nemlig');
  const before = stored();
  const [receipt] = before;
  const [line] = receipt?.lines ?? [];
  if (receipt === undefined || line === undefined) throw new Error('nothing stored');
  // SQLite has no NaN: it becomes NULL, which the column refuses.
  const broken = { ...receipt, lines: [line, { ...line, quantity: Number.NaN }] };
  expect(() => ledger.saveReceipt(broken)).toThrow();
  expect(stored()).toEqual(before);
});

it('keeps the ledger file for its owner only, since it holds the login', () =>
  withLedgerFile((path) => {
    openGroceryLedger(path).close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
  }));
