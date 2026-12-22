
import { timingSafeEqual } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
} from 'prom-client';

// ============================================================
// Types
// ============================================================

export type RpcMethod =
  | 'getEvents'
  | 'simulateTransaction'
  | 'sendTransaction';

type MetricOutcome = 'success' | 'error';

type DatabaseMetricRow = {
  value: number | null;
};

// ============================================================
// Metric definitions
// ============================================================

/**
 * Soroban RPC call duration by method and outcome.
 */
export const rpcCallDuration = new Histogram({
  name: 'aidline_rpc_call_duration_seconds',
  help: 'Soroban RPC call duration in seconds by method and outcome',
  labelNames: ['method', 'outcome'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [],
});

/**
 * Requests refused because the event stream limit was reached.
 */
export const streamRefused = new Counter({
  name: 'aidline_stream_refused_total',
  help: 'GET /events requests refused because the stream limit was reached',
  registers: [],
});

/**
 * Response cache lookups.
 */
export const cacheRequests = new Counter({
  name: 'aidline_cache_requests_total',
  help: 'Response cache lookups by key prefix and result',
  labelNames: ['prefix', 'result'],
  registers: [],
});

/**
 * Keeper TTL extension attempts.
 */
export const keeperBumps = new Counter({
  name: 'aidline_keeper_bumps_total',
  help: 'Keeper TTL extension attempts by outcome',
  labelNames: ['outcome'],
  registers: [],
});

/**
 * Last successful execution timestamp for background jobs.
 */
export const jobLastSuccess = new Gauge({
  name: 'aidline_job_last_success_timestamp_seconds',
  help: 'Unix time of the last successful run of a background job',
  labelNames: ['job'],
  registers: [],
});

/**
 * Background job failures.
 */
export const jobFailures = new Counter({
  name: 'aidline_job_failures_total',
  help: 'Failed runs of a background job',
  labelNames: ['job'],
  registers: [],
});

/**
 * Webhook delivery attempts.
 */
export const webhookDeliveries = new Counter({
  name: 'aidline_webhook_deliveries_total',
  help: 'Webhook delivery attempts by outcome',
  labelNames: ['outcome'],
  registers: [],
});

// ============================================================
// Metric recording helpers
// ============================================================

export function recordJobSuccess(job: string): void {
  jobLastSuccess.set({ job }, Date.now() / 1000);
}

export function recordJobFailure(job: string): void {
  jobFailures.inc({ job });
}

/**
 * Measures an RPC call and records its outcome.
 *
 * Errors are re-thrown unchanged.
 */
export async function timeRpcCall<T>(
  method: RpcMethod,
  call: () => Promise<T>,
): Promise<T> {
  const endTimer = rpcCallDuration.startTimer({ method });

  try {
    const result = await call();

    endTimer({ outcome: 'success' satisfies MetricOutcome });

    return result;
  } catch (error) {
    endTimer({ outcome: 'error' satisfies MetricOutcome });

    throw error;
  }
}

// ============================================================
// Registry helpers
// ============================================================

function registerApplicationMetrics(registry: Registry): void {
  registry.registerMetric(rpcCallDuration);
  registry.registerMetric(streamRefused);
  registry.registerMetric(cacheRequests);
  registry.registerMetric(keeperBumps);
  registry.registerMetric(jobLastSuccess);
  registry.registerMetric(jobFailures);
  registry.registerMetric(webhookDeliveries);
}

function registerHttpMetrics(registry: Registry) {
  const requests = new Counter({
    name: 'aidline_http_requests_total',
    help: 'HTTP requests by method, route and status code',
    labelNames: ['method', 'route', 'status'],
    registers: [registry],
  });

  const duration = new Histogram({
    name: 'aidline_http_request_duration_seconds',
    help: 'HTTP request duration in seconds by method and route',
    labelNames: ['method', 'route'],
    buckets: [
      0.005,
      0.01,
      0.025,
      0.05,
      0.1,
      0.25,
      0.5,
      1,
      2.5,
      5,
    ],
    registers: [registry],
  });

  return { requests, duration };
}

// ============================================================
// Application gauges
// ============================================================

function registerStreamGauge(
  app: FastifyInstance,
  registry: Registry,
): void {
  new Gauge({
    name: 'aidline_stream_open_connections',
    help: 'Open GET /events streams in this process',
    registers: [registry],

    collect() {
      this.set(app.streams.size);
    },
  });
}

function registerLedgerGauges(
  app: FastifyInstance,
  registry: Registry,
): void {
  const registerLedgerGauge = (
    name: string,
    help: string,
    column: string,
  ) => {
    new Gauge({
      name,
      help,
      registers: [registry],

      async collect() {
        try {
          const { rows } = await app.db.query<DatabaseMetricRow>(
            `SELECT ${column} AS value FROM indexer_state WHERE id = 1`,
          );

          const value = rows[0]?.value;

          if (value !== null && value !== undefined) {
            this.set(Number(value));
          }
        } catch (error) {
          app.log.warn(
            { err: error, metric: name },
            'Could not collect ledger metric',
          );
        }
      },
    });
  };

  registerLedgerGauge(
    'aidline_indexed_ledger',
    'Last ledger the indexer has processed',
    'last_ledger',
  );

  registerLedgerGauge(
    'aidline_latest_ledger',
    'Latest ledger seen from the network',
    'latest_ledger',
  );

  registerLedgerGauge(
    'aidline_indexer_lag_ledgers',
    'Ledgers between network tip and indexer',
    'latest_ledger - last_ledger',
  );
}

function registerIndexedEventsGauge(
  app: FastifyInstance,
  registry: Registry,
): void {
  new Gauge({
    name: 'aidline_indexed_events_total',
    help: 'Indexed events by decoded event type',
    labelNames: ['event_type'],
    registers: [registry],

    async collect() {
      try {
        const { rows } = await app.db.query<{
          event_type: string;
          count: number;
        }>(
          `SELECT
             event_type,
             count(*)::int AS count
           FROM indexed_events
           GROUP BY event_type`,
        );

        for (const row of rows) {
          this.set(
            { event_type: row.event_type },
            row.count,
          );
        }
      } catch (error) {
        app.log.warn(
          { err: error },
          'Could not collect indexed event metrics',
        );
      }
    },
  });
}

function registerIndexerSyncGauge(
  app: FastifyInstance,
  registry: Registry,
): void {
  new Gauge({
    name: 'aidline_indexer_seconds_since_sync',
    help: 'Seconds since last successful indexer sync (-1 when never synced)',
    registers: [registry],

    async collect() {
      try {
        const { rows } = await app.db.query<{
          updated_at: Date | string | null;
        }>(
          'SELECT updated_at FROM indexer_state WHERE id = 1',
        );

        const updatedAt = rows[0]?.updated_at;

        if (!updatedAt) {
          this.set(-1);
          return;
        }

        const timestamp = new Date(updatedAt).getTime();

        if (!Number.isFinite(timestamp)) {
          this.set(-1);
          return;
        }

        this.set(
          Math.max(0, (Date.now() - timestamp) / 1000),
        );
      } catch (error) {
        app.log.warn(
          { err: error },
          'Could not collect indexer sync metric',
        );
      }
    },
  });
}

function registerWebhookRetryGauge(
  app: FastifyInstance,
  registry: Registry,
): void {
  new Gauge({
    name: 'aidline_webhook_deliveries_waiting_retry',
    help: 'Webhook deliveries waiting for retry after a failed attempt',
    registers: [registry],

    async collect() {
      try {
        const { rows } = await app.db.query<{ count: number }>(
          `SELECT count(*)::int AS count
           FROM webhook_deliveries
           WHERE status = 'pending'
             AND attempts > 0`,
        );

        this.set(rows[0]?.count ?? 0);
      } catch (error) {
        app.log.warn(
          { err: error },
          'Could not collect webhook retry metrics',
        );
      }
    },
  });
}

function registerDatabaseGauges(
  app: FastifyInstance,
  registry: Registry,
): void {
  registerLedgerGauges(app, registry);
  registerIndexedEventsGauge(app, registry);
  registerIndexerSyncGauge(app, registry);
  registerWebhookRetryGauge(app, registry);
}

// ============================================================
// HTTP request instrumentation
// ============================================================

function registerRequestHooks(
  app: FastifyInstance,
  requests: Counter,
  duration: Histogram,
): void {
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';

    // Do not include Prometheus scrapes in application traffic metrics.
    if (route === '/metrics') {
      return;
    }

    const labels = {
      method: request.method,
      route,
    };

    requests.inc({
      ...labels,
      status: String(reply.statusCode),
    });

    duration.observe(
      labels,
      reply.elapsedTime / 1000,
    );
  });
}

// ============================================================
// Metrics authentication
// ============================================================

function isAuthorized(
  authorization: string | undefined,
  expectedToken: string,
): boolean {
  const match = /^Bearer ([^\s]+)$/i.exec(authorization ?? '');

  const suppliedToken = match?.[1];

  if (!suppliedToken) {
    return false;
  }

  const expectedBytes = Buffer.from(expectedToken);
  const suppliedBytes = Buffer.from(suppliedToken);

  if (expectedBytes.length !== suppliedBytes.length) {
    return false;
  }

  return timingSafeEqual(expectedBytes, suppliedBytes);
}

// ============================================================
// Metrics endpoint
// ============================================================

function registerMetricsEndpoint(
  app: FastifyInstance,
  registry: Registry,
): void {
  app.get(
    '/metrics',
    { schema: { hide: true } },

    async (request, reply) => {
      const expectedToken = app.config.METRICS_TOKEN;

      if (
        expectedToken &&
        !isAuthorized(
          request.headers.authorization,
          expectedToken,
        )
      ) {
        return reply.code(401).send({
          error: 'unauthorized',
          message: 'Metrics authorization required',
        });
      }

      reply.header('content-type', registry.contentType);

      return registry.metrics();
    },
  );
}

// ============================================================
// Public registration function
// ============================================================

/**
 * Registers Prometheus metrics on the root Fastify application.
 *
 * Includes:
 * - Default Node.js process metrics.
 * - HTTP request counters and duration histograms.
 * - Soroban RPC metrics.
 * - Event stream metrics.
 * - Indexer and ledger metrics.
 * - Background job metrics.
 * - Webhook metrics.
 * - Authenticated Prometheus endpoint.
 */
export function registerMetrics(app: FastifyInstance): void {
  const registry = new Registry();

  // Default Node.js runtime metrics.
  collectDefaultMetrics({ register: registry });

  // Application-wide metrics.
  registerApplicationMetrics(registry);

  // HTTP metrics.
  const { requests, duration } = registerHttpMetrics(registry);

  // Application gauges.
  registerStreamGauge(app, registry);
  registerDatabaseGauges(app, registry);

  // Instrument all root application routes.
  registerRequestHooks(app, requests, duration);

  // Expose Prometheus endpoint.
  registerMetricsEndpoint(app, registry);
}
