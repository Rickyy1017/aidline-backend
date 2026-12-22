import type { FastifyInstance } from 'fastify';

import { documentRoute } from '../lib/openapi.js';

/** #212: who currently holds each role, and who the slasher is, as recorded
 * from on-chain `role_grnt` / `role_rvk` / `slasher` events. */
export async function roleRoutes(app: FastifyInstance) {
  const rolesDocs = documentRoute({
    tag: 'platform',
    summary: 'Current role holders and the slasher',
    description:
      'Returns who currently holds each role (Admin, VerifierManager, Slasher), as recorded from on-chain role grant, revoke and slasher-change events. The slasher is the current holder of the Slasher role.',
    response: {
      200: {
        type: 'object',
        properties: {
          role_holders: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                account: { type: 'string', description: 'Stellar account address' },
                role: { type: 'string', enum: ['Admin', 'VerifierManager', 'Slasher'] },
              },
              required: ['account', 'role'],
            },
          },
          slasher: {
            type: ['string', 'null'],
            description:
              'The account currently authorized to slash verifier bonds, or null if none is set.',
          },
        },
        required: ['role_holders', 'slasher'],
      },
    },
  });

  app.get('/roles', rolesDocs, async () => {
    const { rows } = await app.db.query<{ account: string; role: string }>(
      `SELECT account, role FROM role_holders ORDER BY role, account`,
    );
    const slasher = rows.find((r) => r.role === 'Slasher')?.account ?? null;
    return {
      role_holders: rows.map(({ account, role }) => ({ account, role })),
      slasher,
    };
  });
}
