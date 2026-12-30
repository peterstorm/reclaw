import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ListedPurchase, Receipt, Store, StoreError } from '../core/groceries.js';
import { isoDateSchema } from '../core/iso-date.js';
import { err, ok } from '../core/types.js';
import { openGroceryLedger } from '../infra/grocery-ledger.js';
import { type GroceryPorts, runScheduledGrocerySync, syncStore } from './grocery-sync.js';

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
  };
  const ledger = openGroceryLedger(':memory:');
  for (const store of loggedIn) ledger.saveLogin(store, 'session 1');
  const ports: GroceryPorts = {
    ledger,
    now: () => new Date('2026-12-30T05:50:00Z'),
    pause: async () => {},
    connect: (name, session, renewed) => {
      store.connectedWith.push(`${name} ${session}`);
      return {
        purchases: async () => {
          renewed('session 2');
          const failure = store.failing.get('list') ?? store.failing.get(name);
          return failure === undefined ? ok(store.purchases) : err(failure);
        },
        receipt: async ({ id, date, hundredths }) => {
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
  const stored = () => ledger.receipts('2000-01-01', '2100-01-01');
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
    expect(ledger.receipts('2026-12-01', '2026-12-31').map(({ id }) => id)).toEqual(['new']);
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

  it('says once that the login has ended', async () => {
    const { store, ports } = setUp();
    store.failing.set('list', { kind: 'login-ended' });
    expect(await runScheduledGrocerySync(ports)).toEqual({
      kind: 'message',
      text: expect.stringContaining('nemlig.com needs a login.'),
    });
    expect(await runScheduledGrocerySync(ports)).toEqual({ kind: 'silent' });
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

it('keeps the ledger file for its owner only, since it holds the login', () =>
  withLedgerFile((path) => {
    openGroceryLedger(path).close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
  }));
