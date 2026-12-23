import type { FastifyInstance } from 'fastify';

import { getPlatformStats, getStatsHistory } from '../indexer/stats.js';
import { setCacheHeaders } from '../lib/cache.js';
import { amount, nullableDateTime, nullableInteger, nullableString } from '../lib/openapi.js';

const flag = { type: 'boolean' } as const;
const count = { type: 'integer' } as const;

const statsFields = {
  campaigns: count,
  activeCampaigns: count,
  totalDonated: amount,
  totalReleased: amount,
  totalRefunded: amount,
  donors: count,
  verifiers: count,
  milestonesVerified: count,
  totalPledged: amount,
  totalMatched: amount,
} as const;

/** Consider the indexer stale if it has not written anything in this long. */
const INDEXER_STALE_MS = 60_000;
const STATS_CACHE_KEY = 'stats';

async function getContractState(app: FastifyInstance) {
  const { rows } = await app.db.query<{
    paused: boolean;
    wasm_hash: string | null;
    schema_version: number | null;
    platform_fee_bps: number | null;
    treasury: string | null;
  }>(
    'SELECT paused, wasm_hash, schema_version, platform_fee_bps, treasury FROM contract_state WHERE contract_id = $1',
    [app.config.AIDLINE_CONTRACT_ID],
  );
  return (
    rows[0] ?? {
      paused: false,
      wasm_hash: null,
      schema_version: null,
      platform_fee_bps: null,
      treasury: null,
    }
  );
}

export async function metaRoutes(app: FastifyInstance) {
  const ratesCurrencies = ['usd', 'eur', 'gbp'] as const;
  const ratesTtlMs = 60_000;
  let ratesNextFetchAt = 0;
  let ratesRefreshing: Promise<void> | null = null;
  let lastGoodRates: { rates: Record<string, number>; fetchedAt: number } | null = null;

  app.get(
    '/rates',
    {
      schema: {
        tags: ['platform'],
        summary: 'Server-cached fiat exchange rates',
        response: {
          200: {
            type: 'object',
            properties: {
              rates: { type: 'object', additionalProperties: { type: 'number' } },
              fetchedAt: { type: 'string', format: 'date-time' },
              ageSeconds: { type: 'integer', minimum: 0 },
              stale: { type: 'boolean' },
            },
          },
          503: {
            type: 'object',
            properties: { error: { type: 'string' } },
          },
        },
      },
    },
    async (_req, reply) => {
      const refresh = async () => {
        const response = await fetch(app.config.RATES_UPSTREAM_URL);
        if (!response.ok) throw new Error(`rates upstream returned ${response.status}`);
        const body = (await response.json()) as { stellar?: Record<string, unknown> };
        const source = body.stellar;
        if (!source) throw new Error('rates upstream returned no stellar rates');
        const rates: Record<string, number> = {};
        for (const currency of ratesCurrencies) {
          const value = source[currency];
          if (typeof value !== 'number' || !Number.isFinite(value)) {
            throw new Error(`rates upstream returned no ${currency} rate`);
          }
          rates[currency] = value;
        }
        lastGoodRates = { rates, fetchedAt: Date.now() };
      };

      const now = Date.now();
      if (now >= ratesNextFetchAt) {
        if (!ratesRefreshing) {
          ratesRefreshing = (async () => {
            try {
              await refresh();
            } catch (err) {
              app.log.warn({ err }, 'fiat rates upstream fetch failed');
            } finally {
              ratesNextFetchAt = Date.now() + ratesTtlMs;
              ratesRefreshing = null;
            }
          })();
        }
        await ratesRefreshing;
      }

      if (lastGoodRates) {
        const ageSeconds = Math.max(0, Math.floor((Date.now() - lastGoodRates.fetchedAt) / 1000));
        return {
          rates: lastGoodRates.rates,
          fetchedAt: new Date(lastGoodRates.fetchedAt).toISOString(),
          ageSeconds,
          stale: ageSeconds >= ratesTtlMs / 1000,
        };
      }

      reply.code(503);
      return { error: 'Fiat exchange rates are temporarily unavailable' };
    },
  );

  app.get(
    '/admin',
    {
      schema: {
        tags: ['platform'],
        summary: 'Current indexed admin set and change history',
        response: {
          200: {
            type: 'object',
            properties: {
              admins: { type: 'array', items: { type: 'string' } },
              changes: { type: 'array' },
            },
          },
        },
      },
    },
    async () => {
      const { rows } = await app.db.query<{
        admin: string;
        action: 'added' | 'removed';
        contract_id: string;
        ledger: number;
        tx_hash: string;
        created_at: string | Date;
      }>(
        `SELECT admin, action, contract_id, ledger, tx_hash, created_at
         FROM admin_changes ORDER BY created_at ASC, ledger ASC, event_id ASC`,
      );
      const admins = new Set<string>();
      for (const row of rows) {
        if (row.action === 'added') admins.add(row.admin);
        else admins.delete(row.admin);
      }
      return { admins: [...admins].sort(), changes: rows };
    },
  );
  // Kept for backwards compatibility with existing monitors.
  // #3: report indexer lag (difference between the chain's latest ledger and the indexed ledger)
  app.get(
    '/health',
    {
      schema: {
        tags: ['platform'],
        summary: 'Indexer lag and last sync time',
        response: {
          200: {
            type: 'object',
            properties: {
              ok: flag,
              indexedLedger: nullableInteger,
              latestLedger: nullableInteger,
              lagLedgers: nullableInteger,
              lastSyncedAt: nullableDateTime,
              secondsSinceSync: nullableInteger,
              stale: flag,
              paused: flag,
            },
          },
        },
      },
    },
    async () => {
      const { rows } = await app.db.query<{
        last_ledger: number | null;
        latest_ledger: number | null;
        updated_at: string | Date | null;
      }>('SELECT last_ledger, latest_ledger, updated_at FROM indexer_state WHERE id = 1');
      const contractState = await getContractState(app);
      const row = rows[0];
      const indexedLedger = row?.last_ledger ?? null;
      const latestLedger = row?.latest_ledger ?? null;
      const lagLedgers =
        indexedLedger !== null && latestLedger !== null ? latestLedger - indexedLedger : null;
      const lastSyncedAt = row?.updated_at ? new Date(row.updated_at).toISOString() : null;
      const secondsSinceSync = lastSyncedAt
        ? Math.max(0, Math.floor((Date.now() - new Date(lastSyncedAt).getTime()) / 1000))
        : null;
      const stale = secondsSinceSync === null || secondsSinceSync * 1000 > INDEXER_STALE_MS;
      return {
        ok: true,
        indexedLedger,
        latestLedger,
        lagLedgers,
        lastSyncedAt,
        secondsSinceSync,
        stale,
        paused: contractState.paused,
      };
    },
  );

  /** Liveness: the process is running. Deliberately does not touch the database. */
  app.get(
    '/live',
    {
      schema: {
        tags: ['platform'],
        summary: 'Liveness probe',
        response: { 200: { type: 'object', properties: { ok: flag } } },
      },
    },
    async () => ({ ok: true }),
  );

  /** Readiness: the database and storage are reachable, and the indexer is current when enabled. */
  const readyBody = {
    type: 'object',
    properties: {
      ready: flag,
      checks: {
        type: 'object',
        properties: {
          database: { type: 'string' },
          indexer: { type: 'string' },
          storage: { type: 'string' },
          contract: { type: 'string' },
        },
      },
    },
  } as const;
  app.get(
    '/ready',
    {
      schema: {
        tags: ['platform'],
        summary: 'Readiness probe, including indexer freshness and contract pause state',
        response: { 200: readyBody, 503: { ...readyBody, description: 'Not ready' } },
      },
    },
    async (_req, reply) => {
      const checks: {
        database: string;
        indexer: string;
        storage: string;
        contract: string;
      } = {
        database: 'ok',
        indexer: 'ok',
        storage: 'ok',
        contract: 'ok',
      };

      try {
        await app.db.query('SELECT 1');
      } catch {
        checks.database = 'unavailable';
      }

      const indexerEnabled = app.config.INDEXER_ENABLED && Boolean(app.config.AIDLINE_CONTRACT_ID);
      if (checks.database === 'ok' && app.config.AIDLINE_CONTRACT_ID) {
        try {
          checks.contract = (await getContractState(app)).paused ? 'paused' : 'ok';
        } catch {
          checks.contract = 'unavailable';
        }
      }
      if (checks.database === 'ok' && indexerEnabled) {
        try {
          const { rows } = await app.db.query<{ updated_at: string | Date | null }>(
            'SELECT updated_at FROM indexer_state WHERE id = 1',
          );
          const updatedAt = rows[0]?.updated_at;
          if (!updatedAt) {
            checks.indexer = 'not_synced';
          } else {
            const lastSync = new Date(updatedAt).getTime();
            checks.indexer = Date.now() - lastSync <= INDEXER_STALE_MS ? 'ok' : 'stale';
          }
        } catch {
          checks.indexer = 'unavailable';
        }
      }

      try {
        await app.storage.check?.();
      } catch {
        checks.storage = 'unavailable';
      }

      const ready =
        checks.database === 'ok' &&
        checks.indexer === 'ok' &&
        checks.storage === 'ok' &&
        checks.contract === 'ok';
      if (!ready) reply.code(503);
      return { ready, checks };
    },
  );

  /** Everything a frontend needs to talk to the right contract. */
  app.get(
    '/config',
    {
      schema: {
        tags: ['platform'],
        summary: 'Network and contract ids for building transactions',
        response: {
          200: {
            type: 'object',
            properties: {
              network: { type: 'string', enum: ['testnet', 'mainnet', 'futurenet'] },
              networkPassphrase: { type: 'string' },
              rpcUrl: { type: 'string' },
              contractId: { type: 'string' },
              tokenId: { type: 'string' },
              paused: flag,
              wasmHash: nullableString,
              schemaVersion: nullableInteger,
              platformFeeBps: nullableInteger,
              treasury: nullableString,
            },
          },
        },
      },
    },
    async () => {
      const state = await getContractState(app);
      return {
        network: app.config.AIDLINE_NETWORK,
        networkPassphrase: app.config.networkPassphrase,
        rpcUrl: app.config.AIDLINE_RPC_URL,
        contractId: app.config.AIDLINE_CONTRACT_ID,
        tokenId: app.config.AIDLINE_TOKEN_ID,
        paused: state.paused,
        wasmHash: state.wasm_hash,
        schemaVersion: state.schema_version,
        platformFeeBps: state.platform_fee_bps,
        treasury: state.treasury,
      };
    },
  );

  app.get(
    '/tokens',
    {
      schema: {
        tags: ['platform'],
        summary: 'Current token allowlist for the configured contract',
        response: {
          200: {
            type: 'object',
            properties: { items: { type: 'array', items: { type: 'string' } } },
          },
        },
      },
    },
    async () => {
      const { rows } = await app.db.query<{ token_id: string }>(
        `SELECT token_id FROM contract_tokens
         WHERE contract_id = $1 AND allowed = true
         ORDER BY token_id`,
        [app.config.AIDLINE_CONTRACT_ID],
      );
      return { items: rows.map((row) => row.token_id) };
    },
  );

  app.get(
    '/stats',
    {
      schema: {
        tags: ['platform'],
        summary: 'Aggregate totals across all campaigns',
        response: {
          200: { type: 'object', properties: statsFields },
        },
      },
    },
    async (_req, reply) => {
      const cached = app.cache.get<unknown>(STATS_CACHE_KEY);
      setCacheHeaders(reply, cached !== undefined);
      if (cached !== undefined) return cached;

      const stats = await getPlatformStats(app.db);
      app.cache.set(STATS_CACHE_KEY, stats);
      return stats;
    },
  );

  app.get(
    '/stats/history',
    {
      schema: {
        tags: ['platform'],
        summary: 'Daily stats snapshots, oldest first',
        response: {
          200: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    snapshotDate: { type: 'string', format: 'date' },
                    ...statsFields,
                  },
                },
              },
            },
          },
        },
      },
    },
    async () => {
      const history = await getStatsHistory(app.db);
      return { items: history };
    },
  );
}
