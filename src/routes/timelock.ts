import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { pagination } from '../lib/http.js';
import { documentRoute, errorResponse, nullableDateTime, nullableString } from '../lib/openapi.js';

const query = z
  .object({ status: z.enum(['queued', 'cancelled', 'executed']).optional() })
  .extend(pagination.shape);

/** #213: sensitive admin actions and their time lock, so donors see a change before it lands. */
export async function timelockRoutes(app: FastifyInstance) {
  const timelockDocs = documentRoute({
    tag: 'platform',
    summary: 'Admin actions in the time lock: queued, cancelled and executed',
    description:
      'Sensitive admin actions wait out a delay on chain before anyone may execute them. Newest first, optionally only one status. `eta` is the earliest time the action can run.',
    querystring: query,
    response: {
      200: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                actionId: { type: 'string' },
                contractId: { type: 'string' },
                status: { type: 'string', enum: ['queued', 'cancelled', 'executed'] },
                eta: {
                  ...nullableDateTime,
                  description: 'Null when the action was queued before the indexed history starts',
                },
                queuedAt: nullableDateTime,
                queuedTxHash: nullableString,
                resolvedAt: {
                  ...nullableDateTime,
                  description: 'When the action was cancelled or executed. Null while queued',
                },
                resolvedTxHash: nullableString,
              },
            },
          },
          total: { type: 'integer', description: 'Total matching actions, ignoring paging' },
        },
      },
      400: errorResponse('The status, limit or offset is invalid'),
    },
  });

  app.get('/timelock', timelockDocs, async (req) => {
    const { status, limit, offset } = query.parse(req.query);
    const where = '$1::text IS NULL OR status = $1';
    const [{ rows }, { rows: totals }] = await Promise.all([
      app.db.query(
        `SELECT action_id::text AS "actionId", contract_id AS "contractId", status, eta,
                queued_at AS "queuedAt", queued_tx_hash AS "queuedTxHash",
                resolved_at AS "resolvedAt", resolved_tx_hash AS "resolvedTxHash"
         FROM timelock_actions WHERE ${where}
         ORDER BY COALESCE(queued_at, resolved_at) DESC, action_id DESC, contract_id
         LIMIT $2 OFFSET $3`,
        [status ?? null, limit, offset],
      ),
      app.db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM timelock_actions WHERE ${where}`,
        [status ?? null],
      ),
    ]);
    return { items: rows, total: totals[0]?.count ?? 0 };
  });
}
