import type { rpc } from '@stellar/stellar-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import type { Db } from '../src/db/pool.js';
import { Indexer } from '../src/indexer/indexer.js';
import { decodeEvent } from '../src/stellar/events.js';
import { CONTRACT_ID, events, resetDb, setupApp } from './helpers.js';

const { app, db } = (await setupApp()) as { app: FastifyInstance; db: Db };

const ETA = 1_800_000_000n;
const ETA_ISO = new Date(Number(ETA) * 1000).toISOString();

/** Indexes one page of raw events, as the server does. */
async function index(...page: rpc.Api.EventResponse[]) {
  const indexer = new Indexer({
    db,
    contractId: CONTRACT_ID,
    pollMs: 1000,
    log: app.log,
    source: {
      getEvents: async () => ({ events: page, cursor: 'c', latestLedger: 100 }) as never,
      getHealth: async () => ({ oldestLedger: 1, latestLedger: 100 }),
    },
    contract: {
      getCampaign: async () => {
        throw new Error('time lock events carry no campaign');
      },
    },
  });
  await indexer.syncOnce();
}

async function list(qs = '') {
  const res = await app.inject({ url: `/timelock${qs}` });
  expect(res.statusCode).toBe(200);
  return res.json() as { items: Record<string, unknown>[]; total: number };
}

beforeEach(() => resetDb(db));
afterAll(async () => {
  await app.close();
  await db.end();
});

describe('time lock events (#213)', () => {
  it('decodes tl_queue, tl_cancel and tl_exec', () => {
    expect(decodeEvent(events.actionQueued(7n, ETA))).toMatchObject({
      type: 'timelock_queued',
      actionId: 7n,
      eta: ETA,
    });
    expect(decodeEvent(events.actionCancelled(7n))).toMatchObject({
      type: 'timelock_cancelled',
      actionId: 7n,
    });
    expect(decodeEvent(events.actionExecuted(7n))).toMatchObject({
      type: 'timelock_executed',
      actionId: 7n,
    });
  });

  it('records a tl_queue event without an eta as unknown instead of stalling the page', async () => {
    const malformed = { ...events.actionQueued(1n, ETA), value: events.actionCancelled(1n).value };
    await index(malformed, events.actionQueued(2n, ETA));

    const { rows } = await db.query('SELECT event_type FROM indexed_events ORDER BY event_id');
    expect(rows.map((r) => r.event_type)).toEqual(['unknown', 'timelock_queued']);
    expect((await list()).items.map((a) => a.actionId)).toEqual(['2']);
  });
});

describe('GET /timelock (#213)', () => {
  it('is empty before any action is indexed', async () => {
    expect(await list()).toEqual({ items: [], total: 0 });
  });

  it('lists queued, cancelled and executed actions with their eta', async () => {
    const queued = [1n, 2n, 3n].map((id) => events.actionQueued(id, ETA));
    const cancelled = events.actionCancelled(2n);
    const executed = events.actionExecuted(3n);
    await index(...queued, cancelled, executed);

    const { items, total } = await list();
    expect(total).toBe(3);
    const byId = Object.fromEntries(items.map((a) => [a.actionId, a]));
    expect(byId['1']).toEqual({
      actionId: '1',
      contractId: CONTRACT_ID,
      status: 'queued',
      eta: ETA_ISO,
      queuedAt: new Date(queued[0]!.ledgerClosedAt).toISOString(),
      queuedTxHash: queued[0]!.txHash,
      resolvedAt: null,
      resolvedTxHash: null,
    });
    expect(byId['2']).toMatchObject({
      status: 'cancelled',
      eta: ETA_ISO,
      resolvedAt: new Date(cancelled.ledgerClosedAt).toISOString(),
      resolvedTxHash: cancelled.txHash,
    });
    expect(byId['3']).toMatchObject({
      status: 'executed',
      eta: ETA_ISO,
      resolvedTxHash: executed.txHash,
    });
  });

  it('filters by status, pages, and rejects an unknown status', async () => {
    await index(
      events.actionQueued(1n, ETA),
      events.actionQueued(2n, ETA),
      events.actionQueued(3n, ETA),
      events.actionExecuted(1n),
    );

    const queued = await list('?status=queued&limit=1');
    expect(queued.total).toBe(2);
    expect(queued.items).toHaveLength(1);
    expect((await list('?status=executed')).items.map((a) => a.actionId)).toEqual(['1']);
    expect((await list('?status=cancelled')).total).toBe(0);
    expect((await app.inject({ url: '/timelock?status=pending' })).statusCode).toBe(400);
  });

  it('keeps an action whose queue event was never indexed, with a null eta', async () => {
    await index(events.actionExecuted(9n));
    expect((await list()).items[0]).toMatchObject({
      actionId: '9',
      status: 'executed',
      eta: null,
      queuedAt: null,
    });
  });

  it('does not reopen a resolved action when its queue event arrives late or is replayed', async () => {
    const queue = events.actionQueued(4n, ETA);
    await index(events.actionCancelled(4n));
    await index(queue);
    await index(queue);

    const { items, total } = await list();
    expect(total).toBe(1);
    expect(items[0]).toMatchObject({ status: 'cancelled', eta: ETA_ISO });
  });
});
