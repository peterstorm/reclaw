import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ListedPurchase, Receipt, StoreError } from '../core/groceries.js';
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
});

const setUp = ({ loggedIn = true } = {}) => {
  const store = {
    purchases: [purchase('new', '2026-12-28'), purchase('old', '2026-10-01')],
    price: 5000,
    failing: new Map<string, StoreError>(),
    read: [] as string[],
    connectedWith: [] as string[],
  };
  const ledger = openGroceryLedger(':memory:');
  if (loggedIn) ledger.saveLogin('nemlig', 'cookie=1');
  const ports: GroceryPorts = {
    ledger,
    now: () => new Date('2026-12-30T05:50:00Z'),
    pause: async () => {},
    connect: (_store, cookies) => {
      store.connectedWith.push(cookies);
      return {
        purchases: async () => {
          const failure = store.failing.get('list');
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
          const receipt: Receipt = { store: 'nemlig', id, date, hundredths, lines: [line] };
          return ok(receipt);
        },
        cookies: () => 'cookie=2',
      };
    },
  };
  const stored = () => ledger.receipts('2000-01-01', '2100-01-01');
  return { store, ledger, ports, stored };
};

describe('syncStore', () => {
  it('stores every receipt, oldest first in answers, and the renewed cookies', async () => {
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
    expect(store.connectedWith).toEqual(['cookie=1']);
    expect(ledger.login('nemlig')).toEqual({ kind: 'active', cookies: 'cookie=2' });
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
    expect(ledger.login('nemlig').kind).toBe('active');
    store.failing.clear();
    await syncStore(ports, 'nemlig');
    expect(stored().map(({ id }) => id)).toEqual(['old', 'new']);
  });

  it.each(['list', 'new'])('forgets the cookies when the login ended at %s', async (step) => {
    const { store, ledger, ports } = setUp();
    store.failing.set(step, { kind: 'login-ended' });
    await syncStore(ports, 'nemlig');
    expect(ledger.login('nemlig')).toEqual({ kind: 'ended', at: '2026-12-30T05:50:00.000Z' });
    // A new login starts over.
    ledger.saveLogin('nemlig', 'cookie=3');
    expect(ledger.login('nemlig')).toEqual({ kind: 'active', cookies: 'cookie=3' });
  });
});

describe('the scheduled run', () => {
  it('is silent before the first login, and asks the store nothing', async () => {
    const { store, ports } = setUp({ loggedIn: false });
    expect(await runScheduledGrocerySync(ports, 'nemlig')).toEqual({ kind: 'silent' });
    expect(store.connectedWith).toEqual([]);
  });

  it('is silent when all went well', async () => {
    const { ports, stored } = setUp();
    expect(await runScheduledGrocerySync(ports, 'nemlig')).toEqual({ kind: 'silent' });
    expect(stored()).toHaveLength(2);
  });

  it('says once that the login has ended', async () => {
    const { store, ports } = setUp();
    store.failing.set('list', { kind: 'login-ended' });
    expect(await runScheduledGrocerySync(ports, 'nemlig')).toEqual({
      kind: 'message',
      text: expect.stringContaining('nemlig.com needs a login.'),
    });
    expect(await runScheduledGrocerySync(ports, 'nemlig')).toEqual({ kind: 'silent' });
  });

  it('throws on a failure that a retry may mend', async () => {
    const { store, ports } = setUp();
    store.failing.set('list', { kind: 'unreachable', message: 'no route' });
    await expect(runScheduledGrocerySync(ports, 'nemlig')).rejects.toThrow('no route');
  });
});

it('keeps the ledger file for its owner only, since it holds the login', () => {
  const dir = mkdtempSync(join(tmpdir(), 'groceries-'));
  try {
    const path = join(dir, 'state/groceries.sqlite');
    openGroceryLedger(path).close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'state')).mode & 0o777).toBe(0o700);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
