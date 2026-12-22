import { describe, expect, it, vi } from 'vitest';

import { EventStreamHub, type StreamEvent, type Subscriber } from '../src/lib/stream.js';
import type { AidlineEvent } from '../src/stellar/events.js';

function donation(campaignId: bigint, eventId: string): AidlineEvent {
  return {
    type: 'donated',
    eventId,
    ledger: 1,
    txHash: 'tx',
    closedAt: new Date('2026-01-01T00:00:00Z'),
    contractId: 'CONTRACT',
    campaignId,
    donor: 'GDONOR',
    amount: 10n,
  };
}

function subscriber(campaignId: string | null, client = '192.0.2.1') {
  const received: StreamEvent[] = [];
  const sub: Subscriber = {
    campaignId,
    client,
    deliver: (ev: StreamEvent) => {
      received.push(ev);
    },
    close: vi.fn(),
  };
  return { sub, received };
}

describe('EventStreamHub publish', () => {
  it('delivers only events for the campaign a subscriber filtered on', () => {
    const hub = new EventStreamHub(10, 10);
    const one = subscriber('1');
    const all = subscriber(null);
    hub.add(one.sub);
    hub.add(all.sub);

    hub.publish([donation(1n, 'e1'), donation(2n, 'e2')]);

    expect(one.received.map((ev) => ev.id)).toEqual(['e1']);
    expect(one.received[0]?.campaignId).toBe('1');
    expect(all.received.map((ev) => ev.id)).toEqual(['e1', 'e2']);
  });
});

describe('EventStreamHub limit', () => {
  it('reports full once maxStreams subscribers are open', () => {
    const hub = new EventStreamHub(2, 2);
    const first = subscriber(null);
    const second = subscriber(null);

    expect(hub.isFull()).toBe(false);
    hub.add(first.sub);
    expect(hub.isFull()).toBe(false);
    hub.add(second.sub);
    expect(hub.size).toBe(2);
    expect(hub.isFull()).toBe(true);

    hub.remove(first.sub);
    expect(hub.size).toBe(1);
    expect(hub.isFull()).toBe(false);
  });
});

describe('EventStreamHub per-client limit (#239)', () => {
  it('counts each client separately and frees a slot when a stream closes', () => {
    const hub = new EventStreamHub(10, 2);
    const first = subscriber(null, '192.0.2.1');
    hub.add(first.sub);
    expect(hub.isClientFull('192.0.2.1')).toBe(false);
    hub.add(subscriber(null, '192.0.2.1').sub);

    expect(hub.isClientFull('192.0.2.1')).toBe(true);
    expect(hub.isClientFull('192.0.2.2')).toBe(false);
    expect(hub.isFull()).toBe(false);

    hub.remove(first.sub);
    expect(hub.isClientFull('192.0.2.1')).toBe(false);
  });
});

describe('EventStreamHub unsubscribe', () => {
  it('stops delivering to a removed subscriber', () => {
    const hub = new EventStreamHub(10, 10);
    const gone = subscriber(null);
    const kept = subscriber(null);
    hub.add(gone.sub);
    hub.add(kept.sub);

    hub.remove(gone.sub);
    hub.publish([donation(1n, 'e1')]);

    expect(gone.received).toEqual([]);
    expect(kept.received.map((ev) => ev.id)).toEqual(['e1']);
    expect(hub.size).toBe(1);
  });

  it('ignores removing a subscriber that was never added', () => {
    const hub = new EventStreamHub(10, 10);
    hub.remove(subscriber(null).sub);
    expect(hub.size).toBe(0);
  });
});

describe('EventStreamHub closeAll', () => {
  it('closes every open stream once and forgets them', () => {
    const hub = new EventStreamHub(10, 10);
    const a = subscriber(null);
    const b = subscriber('1');
    hub.add(a.sub);
    hub.add(b.sub);

    hub.closeAll();

    expect(a.sub.close).toHaveBeenCalledTimes(1);
    expect(b.sub.close).toHaveBeenCalledTimes(1);
    expect(hub.size).toBe(0);

    hub.publish([donation(1n, 'e1')]);
    expect(a.received).toEqual([]);
    expect(b.received).toEqual([]);
  });
});
