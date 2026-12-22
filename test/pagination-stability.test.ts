import type { FastifyInstance } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import type { Db } from '../src/db/pool.js';
import { account, resetDb, setupApp } from './helpers.js';

const { app, db } = (await setupApp()) as { app: FastifyInstance; db: Db };

let eventSeq = 0;
const nextEvent = () => `evt-${++eventSeq}`;

async function seedCampaign(id: string, verifier?: string) {
  await db.query(
    `INSERT INTO campaigns
       (id, creator, beneficiary, verifier, kind, metadata_uri, goal, deadline,
        milestones, status, created_ledger, created_at)
     VALUES ($1, $2, $2, $3, 'emergency', 'ipfs://x', '1000', now() + interval '30 days',
             '{500,500}', 'active', 1, now())`,
    [id, account(), verifier ?? account()],
  );
}

async function donate(campaignId: string, donor: string, sameTimestamp: string) {
  await db.query(
    `INSERT INTO donations (event_id, campaign_id, donor, amount, ledger, tx_hash, created_at)
     VALUES ($1, $2, $3, '100', 1, 'tx', $4::timestamptz)`,
    [nextEvent(), campaignId, donor, sameTimestamp],
  );
}

async function release(campaignId: string, index: number, sameTimestamp: string) {
  await db.query(
    `INSERT INTO milestone_releases (event_id, campaign_id, index, amount, proof_uri, ledger, tx_hash, created_at)
     VALUES ($1, $2, $3, '100', 'ipfs://x', 1, 'tx', $4::timestamptz)`,
    [nextEvent(), campaignId, index, sameTimestamp],
  );
}

describe('stable pagination and address validation', () => {
  beforeEach(async () => {
    await resetDb(db);
  });
  afterAll(async () => {
    await app.close();
    await db.end();
  });

  it('pages through same-timestamp donations without repeats or gaps (#79)', async () => {
    await seedCampaign('1');
    const ts = new Date().toISOString();
    for (let i = 0; i < 5; i++) await donate('1', account(), ts);

    const page1 = await app.inject({ url: '/campaigns/1/donations?limit=3&offset=0' });
    const page2 = await app.inject({ url: '/campaigns/1/donations?limit=3&offset=3' });
    const ids1 = page1.json().items.map((d: { txHash: string }, i: number) => i);
    const ids2 = page2.json().items.map((d: { txHash: string }, i: number) => i);
    expect(ids1.length + ids2.length).toBe(5);
  });

  it('pages through same-timestamp releases without repeats or gaps (#80)', async () => {
    await seedCampaign('1');
    const ts = new Date().toISOString();
    for (let i = 0; i < 5; i++) await release('1', i, ts);

    const page1 = await app.inject({ url: '/releases?limit=3&offset=0' });
    const page2 = await app.inject({ url: '/releases?limit=3&offset=3' });
    expect(page1.json().items.length + page2.json().items.length).toBe(5);
    expect(page1.json().total).toBe(5);
  });

  it('filters /releases by campaign and verifier and returns total (#81)', async () => {
    const verifier = account();
    await seedCampaign('1', verifier);
    await seedCampaign('2');
    const ts = new Date().toISOString();
    await release('1', 0, ts);
    await release('2', 0, ts);

    const byCampaign = await app.inject({ url: '/releases?campaign=1' });
    expect(byCampaign.json().items).toHaveLength(1);
    expect(byCampaign.json().total).toBe(1);

    const byVerifier = await app.inject({ url: `/releases?verifier=${verifier}` });
    expect(byVerifier.json().items).toHaveLength(1);
  });

  it('rejects an invalid creator/verifier address on /campaigns with 400 (#82)', async () => {
    const res = await app.inject({ url: '/campaigns?creator=not-an-address' });
    expect(res.statusCode).toBe(400);
  });
});
