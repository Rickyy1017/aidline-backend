import { Keypair } from '@stellar/stellar-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import type { Db } from '../src/db/pool.js';
import { signRequest } from '../src/lib/auth.js';
import { account, MAGIC, multipartBody, resetDb, setupApp } from './helpers.js';

// Signed writes are opt-in (REQUIRE_SIGNED_WRITES), so this suite turns them on.
const { app, db } = (await setupApp({ REQUIRE_SIGNED_WRITES: 'true' })) as {
  app: FastifyInstance;
  db: Db;
};
const signer = Keypair.random();
const verifier = Keypair.random();
const stranger = Keypair.random();

const metadata = {
  title: 'Clean water after flooding in Les Cayes',
  summary:
    'Water storage and purification for families displaced by flooding on the southern coast.',
  description: 'The September floods displaced thousands of families. This campaign funds water.',
  location: 'Les Cayes, Haiti',
};

function proofRequest(headers: Record<string, string>) {
  // Real PNG signature bytes, so the upload also passes the file type check.
  const { payload, headers: multipart } = multipartBody([
    { name: 'campaignId', value: '0' },
    { name: 'milestoneIndex', value: '0' },
    { name: 'note', value: 'Water tanks delivered to 3 camps' },
    {
      name: 'files',
      filename: 'tanks.png',
      contentType: 'image/png',
      content: Buffer.concat([MAGIC['image/png']!, Buffer.from('DATA')]),
    },
  ]);
  return app.inject({
    method: 'POST',
    url: '/proofs',
    payload,
    headers: { ...multipart, ...headers },
  });
}

describe('wallet signature authentication', () => {
  beforeEach(async () => {
    await resetDb(db);
    for (const id of ['0', '1']) {
      await db.query(
        `INSERT INTO campaigns
           (id, creator, beneficiary, verifier, kind, metadata_uri, goal, deadline,
            milestones, status, created_ledger, created_at)
         VALUES ($1, $2, $2, $3, 'emergency', 'ipfs://x', '1000', now(), '{500,500}', 'active', 1, now())`,
        [id, account(), verifier.publicKey()],
      );
    }
  });

  afterAll(async () => {
    await app.close();
    await db.end();
  });

  it('rejects unsigned metadata and proof uploads', async () => {
    expect(
      (await app.inject({ method: 'POST', url: '/metadata', payload: metadata })).statusCode,
    ).toBe(401);
    expect((await proofRequest({})).statusCode).toBe(401);
  });

  it('rejects a signature that does not match the claimed address', async () => {
    const headers = signRequest(signer, 'metadata:create');
    headers['x-stellar-address'] = stranger.publicKey();
    const res = await app.inject({
      method: 'POST',
      url: '/metadata',
      payload: metadata,
      headers,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().message).toMatch(/does not match/);
  });

  it('rejects a malformed signature', async () => {
    const headers = signRequest(signer, 'metadata:create');
    headers['x-stellar-signature'] = Buffer.alloc(64).toString('base64');
    const res = await app.inject({
      method: 'POST',
      url: '/metadata',
      payload: metadata,
      headers,
    });
    expect(res.statusCode).toBe(401);
  });

  it('accepts a valid signature and rejects a replay of it', async () => {
    const headers = signRequest(signer, 'metadata:create');
    const first = await app.inject({
      method: 'POST',
      url: '/metadata',
      payload: metadata,
      headers,
    });
    expect(first.statusCode).toBe(201);

    const replay = await app.inject({
      method: 'POST',
      url: '/metadata',
      payload: metadata,
      headers,
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().message).toMatch(/already been used/);
  });

  it('rejects expired signatures', async () => {
    const headers = signRequest(signer, 'metadata:create', { timestamp: Date.now() - 10 * 60_000 });
    const res = await app.inject({
      method: 'POST',
      url: '/metadata',
      payload: metadata,
      headers,
    });
    expect(res.statusCode).toBe(401);
  });

  it('lets only the campaign verifier upload proofs', async () => {
    const asVerifier = await proofRequest(
      signRequest(verifier, 'proof:upload', { campaignId: '0' }),
    );
    expect(asVerifier.statusCode).toBe(201);

    const asStranger = await proofRequest(
      signRequest(stranger, 'proof:upload', { campaignId: '0' }),
    );
    expect(asStranger.statusCode).toBe(403);
  });

  it('rejects a proof signature bound to a different campaign than the body', async () => {
    const headers = signRequest(verifier, 'proof:upload', { campaignId: '1' });
    const res = await proofRequest(headers);
    expect(res.statusCode).toBe(403);
  });

  describe('verifier applications (#237)', () => {
    const apply = (address: string, headers: Record<string, string> = {}, orgName = 'Red Relief') =>
      app.inject({
        method: 'POST',
        url: '/verifiers/applications',
        headers,
        payload: {
          address,
          orgName,
          country: 'Nigeria',
          description: 'Field verification partner for flood response in Kogi state.',
        },
      });
    const stored = async () =>
      (await db.query('SELECT address, org_name FROM verifiers ORDER BY address')).rows;

    it('accepts an application signed by the address it is for', async () => {
      const res = await apply(signer.publicKey(), signRequest(signer, 'verifier:apply'));
      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual({ address: signer.publicKey(), status: 'pending_review' });
      expect(await stored()).toEqual([{ address: signer.publicKey(), org_name: 'Red Relief' }]);
    });

    it('rejects an unsigned application and stores nothing', async () => {
      const res = await apply(signer.publicKey());
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('unauthorized');
      expect(await stored()).toEqual([]);
    });

    it('rejects an application signed by another wallet and keeps the stored one', async () => {
      await apply(signer.publicKey(), signRequest(signer, 'verifier:apply'));
      const res = await apply(
        signer.publicKey(),
        signRequest(stranger, 'verifier:apply'),
        'Impostor',
      );
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('forbidden');
      expect(await stored()).toEqual([{ address: signer.publicKey(), org_name: 'Red Relief' }]);
    });

    it('rejects a stranger signature that claims the applicant address', async () => {
      const headers = signRequest(stranger, 'verifier:apply');
      headers['x-stellar-address'] = signer.publicKey();
      expect((await apply(signer.publicKey(), headers)).statusCode).toBe(401);
      expect(await stored()).toEqual([]);
    });

    it('rejects a signature made for another purpose, and a replayed one', async () => {
      const other = signRequest(signer, 'metadata:create');
      expect((await apply(signer.publicKey(), other)).statusCode).toBe(401);

      const headers = signRequest(signer, 'verifier:apply');
      expect((await apply(signer.publicKey(), headers)).statusCode).toBe(201);
      expect((await apply(signer.publicKey(), headers)).statusCode).toBe(401);
    });
  });
});
