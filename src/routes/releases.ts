import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { etagFor, matchesEtag, setCacheHeaders } from '../lib/cache.js';
import { pagination, stellarAddress } from '../lib/http.js';
import { amount, nullableString, paginationQuery } from '../lib/openapi.js';

const releasesQuery = pagination.extend({
  campaign: z
    .string()
    .regex(/^\d+$/, 'campaign must be a non-negative integer')
    .optional(),
  verifier: stellarAddress.optional(),
});

function toRelativePath(value: string): string | null {
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) return value.replace(/^\/+/, '');
  try {
    const url = new URL(value);
    const match = url.pathname.match(/\/uploads\/(.+)$/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function normalizeProofFiles<T>(proof: T, base: string): T {
  if (!proof || typeof proof !== 'object') return proof;
  const p = proof as Record<string, unknown>;
  const files = p.files;
  if (!Array.isArray(files)) return proof;
  return {
    ...p,
    files: files.map((file) => {
      if (!file || typeof file !== 'object') return file;
      const f = file as Record<string, unknown>;
      const url = typeof f.url === 'string' ? f.url : '';
      const thumb = typeof f.thumbnailUrl === 'string' ? f.thumbnailUrl : '';
      const key = toRelativePath(url);
      const thumbKey = toRelativePath(thumb);
      return {
        ...f,
        ...(key ? { url: `${base}/uploads/${key}` } : {}),
        ...(thumbKey ? { thumbnailUrl: `${base}/uploads/${thumbKey}` } : {}),
      };
    }),
  } as T;
}

const proofFile = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    type: { type: 'string' },
    url: { type: 'string', format: 'uri' },
    thumbnailUrl: { type: 'string', format: 'uri' },
    sha256: nullableString,
  },
} as const;

const release = {
  type: 'object',
  properties: {
    campaignId: { type: 'string' },
    index: { type: 'integer' },
    amount,
    fee: amount,
    netAmount: amount,
    txHash: { type: 'string' },
    releasedAt: { type: 'string', format: 'date-time' },
    proofUri: nullableString,
    kind: { type: 'string', enum: ['emergency', 'climate'] },
    verifier: nullableString,
    verifierName: nullableString,
    campaignTitle: nullableString,
    location: nullableString,
    organizer: nullableString,
    proof: {
      type: ['object', 'null'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        note: { type: 'string' },
        files: { type: 'array', items: proofFile },
      },
    },
  },
} as const;

/** Recent milestone payouts across all campaigns, newest first, with their evidence. */
export async function releaseRoutes(app: FastifyInstance) {
  app.get(
    '/releases',
    {
      schema: {
        tags: ['releases'],
        summary: 'Recent milestone payouts, newest first',
        querystring: {
          type: 'object',
          properties: {
            ...paginationQuery.properties,
            campaign: { type: 'string' },
            verifier: { type: 'string' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: { items: { type: 'array', items: release }, total: { type: 'integer' } },
          },
          304: { type: 'null', description: 'The client already holds this page (ETag match)' },
        },
      },
    },
    async (req, reply) => {
      const q = releasesQuery.parse(req.query);
      // Different pages must never share a cached response.
      const key = `releases:${q.limit}:${q.offset}:${q.campaign ?? ''}:${q.verifier ?? ''}`;
      let result = app.cache.get<{ items: unknown[]; total: number }>(key);
      setCacheHeaders(reply, result !== undefined);
      if (result === undefined) {
        result = await loadReleases(app, q);
        app.cache.set(key, result);
      }

      // The tag is derived from the body, so a client that already holds it gets a 304 with no body.
      const etag = etagFor(result);
      reply.header('etag', etag);
      if (matchesEtag(req, etag)) return reply.code(304).send();
      return result;
    },
  );
}

async function loadReleases(
  app: FastifyInstance,
  q: { limit: number; offset: number; campaign?: string; verifier?: string },
): Promise<{ items: unknown[]; total: number }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.campaign) {
    params.push(q.campaign);
    where.push(`r.campaign_id = $${params.length}`);
  }
  if (q.verifier) {
    params.push(q.verifier);
    where.push(`c.verifier = $${params.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(q.limit, q.offset);
  const { rows } = await app.db.query(
    `SELECT r.campaign_id AS "campaignId", r.index, r.amount, r.fee,
          r.amount - r.fee AS "netAmount", r.tx_hash AS "txHash",
          r.created_at AS "releasedAt", r.proof_uri AS "proofUri",
          c.kind, c.verifier, v.org_name AS "verifierName",
          m.title AS "campaignTitle", m.location, m.organizer,
          CASE WHEN p.id IS NULL THEN NULL ELSE json_build_object(
            'id', p.id, 'note', p.note, 'files', p.files) END AS proof,
          count(*) OVER()::int AS total
   FROM milestone_releases r
   JOIN campaigns c ON c.id = r.campaign_id
   LEFT JOIN campaign_metadata m ON m.id = c.metadata_id
   LEFT JOIN verifiers v ON v.address = c.verifier
   LEFT JOIN proofs p ON p.id = r.proof_id
   ${whereSql}
   ORDER BY r.created_at DESC, r.event_id DESC
   LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  const base = app.config.PUBLIC_BASE_URL;
  return {
    items: rows.map((r) => {
      const { total: _total, ...rest } = r;
      return { ...rest, proof: r.proof ? normalizeProofFiles(r.proof, base) : null };
    }),
    total: rows[0]?.total ?? 0,
  };
}
