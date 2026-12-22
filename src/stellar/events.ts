import { rpc, scValToNative } from '@stellar/stellar-sdk';

interface EventBase {
  eventId: string;
  ledger: number;
  txHash: string;
  closedAt: Date;
  contractId: string;
}

export type AidlineEvent = EventBase &
  (
    | { type: 'campaign_created'; campaignId: bigint; minDonation: bigint | null }
    | { type: 'donated'; campaignId: bigint; donor: string; amount: bigint }
    | {
        type: 'milestone_released';
        campaignId: bigint;
        index: number;
        amount: bigint;
        fee: bigint;
        proofUri: string;
      }
    | { type: 'campaign_cancelled'; campaignId: bigint }
    | { type: 'refunded'; campaignId: bigint; donor: string; amount: bigint }
    | { type: 'verifier_updated'; verifier: string; active: boolean }
    | { type: 'verifier_profile_updated'; verifier: string; profileUri: string }
    | { type: 'verifier_reassigned'; campaignId: bigint; oldVerifier: string; newVerifier: string }
    | { type: 'metadata_updated'; campaignId: bigint; oldUri: string; newUri: string }
    | {
        type: 'deadline_extended';
        campaignId: bigint;
        oldDeadline: bigint;
        newDeadline: bigint;
      }
    | { type: 'platform_fee_updated'; feeBps: number }
    | { type: 'treasury_updated'; treasury: string }
    | {
        type: 'sponsor_pool_deposited';
        campaignId: bigint;
        sponsor: string;
        amount: bigint;
        ratioBps: number;
        cap: bigint;
      }
    | {
        type: 'sponsor_pool_matched';
        campaignId: bigint;
        sponsor: string;
        donor: string;
        donationAmount: bigint;
        matchedAmount: bigint;
      }
    | { type: 'sponsor_pool_returned'; campaignId: bigint; sponsor: string; amount: bigint }
    | { type: 'admin_added'; admin: string }
    | { type: 'admin_removed'; admin: string }
    | { type: 'role_granted'; account: string; role: string }
    | { type: 'role_revoked'; account: string; role: string }
    | { type: 'slasher_changed'; old: string; new: string }
    | { type: 'token_allowlist_updated'; token: string; allowed: boolean }
    | { type: 'contract_paused' }
    | { type: 'contract_unpaused' }
    | { type: 'contract_upgraded'; wasmHash: string }
    | { type: 'contract_migrated'; fromVersion: number; toVersion: number }
    | {
        type: 'pledge_created';
        campaignId: bigint;
        donor: string;
        pledgeId: bigint;
        amount: bigint;
      }
    | { type: 'pledge_pulled'; campaignId: bigint; donor: string; pledgeId: bigint; amount: bigint }
    | {
        type: 'pledge_skipped';
        campaignId: bigint;
        donor: string;
        pledgeId: bigint;
        reason: number;
      }
    | { type: 'pledge_cancelled'; campaignId: bigint; donor: string; pledgeId: bigint }
    | { type: 'pledge_settlement'; campaignId: bigint; milestoneIndex: number; amount: bigint }
    | { type: 'verifier_bond_posted'; verifier: string; amount: bigint }
    | { type: 'verifier_deregistered'; verifier: string; deregisteredAt: bigint }
    | { type: 'bond_withdrawn'; verifier: string; amount: bigint }
    | { type: 'bond_slashed'; verifier: string; campaignId: bigint; amount: bigint }
    | {
        type: 'emergency_advance_released';
        campaignId: bigint;
        verifier: string;
        milestoneIndex: number;
        amount: bigint;
      }
    | { type: 'milestone_proposed'; campaignId: bigint; index: number; readyAt: bigint }
    | { type: 'milestone_blocked'; campaignId: bigint; index: number; blockedBy: string }
    | { type: 'milestone_finalized'; campaignId: bigint; index: number }
    | {
        type: 'milestone_approved';
        campaignId: bigint;
        index: number;
        verifier: string;
        approvalsCount: number;
        threshold: number;
      }
    | {
        type: 'milestone_rejected';
        campaignId: bigint;
        index: number;
        verifier: string;
        reason: number;
        detailsUri: string;
      }
    | { type: 'claimed'; campaignId: bigint; amount: bigint }
    | { type: 'paid'; campaignId: bigint; recipient: string; amount: bigint }
    | { type: 'timelock_queued'; actionId: bigint; eta: bigint }
    | { type: 'timelock_cancelled'; actionId: bigint }
    | { type: 'timelock_executed'; actionId: bigint }
  );

/**
 * Turns a raw RPC event into a typed Aidline event. Returns null for events
 * this indexer does not know about, so new contract events never crash it.
 */
export function decodeEvent(ev: rpc.Api.EventResponse): AidlineEvent | null {
  const topics = ev.topic.map((t) => scValToNative(t));
  const data = (scValToNative(ev.value) ?? {}) as Record<string, unknown>;
  const base: EventBase = {
    eventId: ev.id,
    ledger: ev.ledger,
    txHash: ev.txHash,
    closedAt: new Date(ev.ledgerClosedAt),
    contractId: String(ev.contractId ?? ''),
  };

  switch (topics[0]) {
    case 'created':
    case 'campaign_created': {
      const minDonationValue = Array.isArray(data)
        ? data[6]
        : (data as Record<string, unknown>).min_donation;
      return {
        ...base,
        type: 'campaign_created',
        campaignId: BigInt(topics[1]),
        minDonation:
          minDonationValue === undefined || minDonationValue === null
            ? null
            : BigInt(minDonationValue as bigint),
      };
    }
    case 'donated':
      return {
        ...base,
        type: 'donated',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        amount: BigInt(
          typeof data === 'object' && !Array.isArray(data) && 'amount' in data
            ? (data.amount as bigint)
            : scValToNative(ev.value),
        ),
      };
    case 'released':
    case 'milestone_released': {
      const releaseValues = Array.isArray(data) ? data : null;
      const legacyRelease = releaseValues !== null && typeof releaseValues[1] === 'string';
      const feeValue =
        releaseValues && !legacyRelease
          ? releaseValues[1]
          : ((data as Record<string, unknown>).fee ?? 0n);
      return {
        ...base,
        type: 'milestone_released',
        campaignId: BigInt(topics[1]),
        index: topics[0] === 'released' ? Number(topics[2]) : Number(data.index),
        amount: BigInt((topics[0] === 'released' ? releaseValues?.[0] : data.amount) as bigint),
        fee: BigInt(feeValue as bigint),
        proofUri: String(
          topics[0] === 'released' ? releaseValues?.[legacyRelease ? 1 : 3] : data.proof_uri,
        ),
      };
    }
    case 'canceled':
    case 'campaign_cancelled':
      return { ...base, type: 'campaign_cancelled', campaignId: BigInt(topics[1]) };
    case 'admin_added':
    case 'admin_add':
      return { ...base, type: 'admin_added', admin: String(topics[1] ?? data.admin) };
    case 'admin_removed':
    case 'admin_remove':
      return { ...base, type: 'admin_removed', admin: String(topics[1] ?? data.admin) };
    case 'role_grnt':
      return {
        ...base,
        type: 'role_granted',
        account: String(topics[1]),
        role: roleName(topics[2]),
      };
    case 'role_rvk':
      return {
        ...base,
        type: 'role_revoked',
        account: String(topics[1]),
        role: roleName(topics[2]),
      };
    case 'slasher':
      return {
        ...base,
        type: 'slasher_changed',
        old: String(topics[1]),
        new: String(topics[2]),
      };
    case 'tok_allow': {
      const allowed = scValToNative(ev.value);
      if (typeof allowed !== 'boolean') {
        throw new TypeError('tok_allow event must contain a boolean');
      }
      return { ...base, type: 'token_allowlist_updated', token: String(topics[1]), allowed };
    }
    case 'paused':
      return { ...base, type: 'contract_paused' };
    case 'unpaused':
      return { ...base, type: 'contract_unpaused' };
    case 'upgraded': {
      const wasmHash = scValToNative(ev.value);
      if (!(wasmHash instanceof Uint8Array) || wasmHash.byteLength !== 32) {
        throw new TypeError('upgraded event must contain a 32-byte wasm hash');
      }
      return {
        ...base,
        type: 'contract_upgraded',
        wasmHash: Buffer.from(wasmHash).toString('hex'),
      };
    }
    case 'migrated': {
      const versions = Array.isArray(data)
        ? data
        : [(data as Record<string, unknown>).from, (data as Record<string, unknown>).to];
      if (versions.length < 2) {
        throw new TypeError('migrated event must contain from and to versions');
      }
      const fromVersion = Number(versions[0]);
      const toVersion = Number(versions[1]);
      if (
        !Number.isSafeInteger(fromVersion) ||
        fromVersion < 0 ||
        !Number.isSafeInteger(toVersion) ||
        toVersion < 0
      ) {
        throw new TypeError('migrated event versions must be non-negative integers');
      }
      return { ...base, type: 'contract_migrated', fromVersion, toVersion };
    }
    case 'refunded':
      return {
        ...base,
        type: 'refunded',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        amount: BigInt(data.amount as bigint),
      };
    case 'verifier':
    case 'verifier_updated':
      return {
        ...base,
        type: 'verifier_updated',
        verifier: String(topics[1]),
        active: Boolean(topics[0] === 'verifier' ? scValToNative(ev.value) : data.active),
      };
    case 'vf_prof': {
      if (typeof topics[1] !== 'string' || !topics[1]) {
        throw new TypeError('vf_prof event must contain a verifier address topic');
      }
      const raw = scValToNative(ev.value);
      const nested =
        raw && typeof raw === 'object' ? (raw as Record<string, unknown>).profile_uri : undefined;
      const profileUri = typeof raw === 'string' ? raw : typeof nested === 'string' ? nested : null;
      if (profileUri === null) {
        throw new TypeError('vf_prof event must contain a string profile_uri');
      }
      return {
        ...base,
        type: 'verifier_profile_updated',
        verifier: topics[1],
        profileUri,
      };
    }
    case 'meta_upd': {
      const values = Array.isArray(data)
        ? data
        : [(data as Record<string, unknown>).old_uri, (data as Record<string, unknown>).new_uri];
      if (values.length < 2 || typeof values[0] !== 'string' || typeof values[1] !== 'string') {
        throw new TypeError('meta_upd event must contain string old_uri and new_uri');
      }
      return {
        ...base,
        type: 'metadata_updated',
        campaignId: BigInt(topics[1]),
        oldUri: values[0],
        newUri: values[1],
      };
    }
    case 'dl_ext':
    case 'cmp_ext': {
      const values = Array.isArray(data)
        ? data
        : [
            (data as Record<string, unknown>).old_deadline,
            (data as Record<string, unknown>).new_deadline,
          ];
      if (
        values.length < 2 ||
        values[0] === undefined ||
        values[0] === null ||
        values[1] === undefined ||
        values[1] === null
      ) {
        throw new TypeError(
          `${String(topics[0])} event must contain old_deadline and new_deadline`,
        );
      }
      const oldDeadline = BigInt(values[0] as bigint);
      const newDeadline = BigInt(values[1] as bigint);
      if (oldDeadline < 0n || newDeadline < 0n) {
        throw new TypeError(`${String(topics[0])} deadlines must be non-negative integers`);
      }
      return {
        ...base,
        type: 'deadline_extended',
        campaignId: BigInt(topics[1]),
        oldDeadline,
        newDeadline,
      };
    }
    case 'fee_upd': {
      const raw = scValToNative(ev.value);
      const feeValue =
        typeof raw === 'number' || typeof raw === 'bigint'
          ? raw
          : raw && typeof raw === 'object' && 'fee_bps' in raw
            ? (raw as Record<string, unknown>).fee_bps
            : null;
      if (typeof feeValue !== 'number' && typeof feeValue !== 'bigint') {
        throw new TypeError('fee_upd event must contain an integer fee_bps');
      }
      const feeBps = Number(feeValue);
      if (!Number.isSafeInteger(feeBps) || feeBps < 0) {
        throw new TypeError('fee_upd fee_bps must be a non-negative integer');
      }
      return { ...base, type: 'platform_fee_updated', feeBps };
    }
    case 'tres_upd': {
      const raw = scValToNative(ev.value);
      const nested =
        raw && typeof raw === 'object' ? (raw as Record<string, unknown>).treasury : undefined;
      const treasury =
        typeof topics[1] === 'string' && topics[1]
          ? topics[1]
          : typeof raw === 'string' && raw
            ? raw
            : typeof nested === 'string' && nested
              ? nested
              : null;
      if (!treasury) {
        throw new TypeError('tres_upd event must contain a treasury address');
      }
      return { ...base, type: 'treasury_updated', treasury };
    }
    case 'pl_creat': {
      const values = Array.isArray(data) ? data : [];
      return {
        ...base,
        type: 'pledge_created',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        pledgeId: BigInt(values[0] as bigint),
        amount: BigInt(values[1] as bigint),
      };
    }
    case 'pl_canc':
      return {
        ...base,
        type: 'pledge_cancelled',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        pledgeId: BigInt(data as bigint),
      };
    case 'pl_pull': {
      const values = Array.isArray(data) ? data : [];
      return {
        ...base,
        type: 'pledge_pulled',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        pledgeId: BigInt(values[0] as bigint),
        amount: BigInt(values[1] as bigint),
      };
    }
    case 'pl_skip': {
      const values = Array.isArray(data) ? data : [];
      return {
        ...base,
        type: 'pledge_skipped',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        pledgeId: BigInt(values[0] as bigint),
        reason: Number(values[1]),
      };
    }
    case 'pl_settl':
      return {
        ...base,
        type: 'pledge_settlement',
        campaignId: BigInt(topics[1]),
        milestoneIndex: Number(topics[2]),
        amount: BigInt(data as bigint),
      };
    case 'verifier_bond_posted':
      return {
        ...base,
        type: 'verifier_bond_posted',
        verifier: String(topics[1]),
        amount: BigInt(data.amount as bigint),
      };
    case 'verifier_deregistered':
      return {
        ...base,
        type: 'verifier_deregistered',
        verifier: String(topics[1]),
        deregisteredAt: BigInt(data.deregistered_at as bigint),
      };
    case 'bond_withdrawn':
      return {
        ...base,
        type: 'bond_withdrawn',
        verifier: String(topics[1]),
        amount: BigInt(data.amount as bigint),
      };
    case 'bond_slashed':
      return {
        ...base,
        type: 'bond_slashed',
        verifier: String(topics[1]),
        campaignId: BigInt(topics[2]),
        amount: BigInt(data.slashed_amount as bigint),
      };
    case 'emergency_advance_released':
      return {
        ...base,
        type: 'emergency_advance_released',
        campaignId: BigInt(topics[1]),
        verifier: String(topics[2]),
        milestoneIndex: Number(data.milestone_index),
        amount: BigInt(data.amount as bigint),
      };
    // Restored after a merge dropped them: verifier reassignment (Danlee76, 4ff0c42) and
    // sponsor pool events (Samuel Mmaduabuchi, e6eaeaa).
    case 'vf_reass': {
      const values = scValToNative(ev.value) as unknown[];
      return {
        ...base,
        type: 'verifier_reassigned',
        campaignId: BigInt(topics[1]),
        oldVerifier: String(values[0]),
        newVerifier: String(values[1]),
      };
    }
    case 'sp_depos': {
      const values = scValToNative(ev.value) as unknown[];
      return {
        ...base,
        type: 'sponsor_pool_deposited',
        campaignId: BigInt(topics[1]),
        sponsor: String(topics[2]),
        amount: BigInt(values[0] as bigint),
        ratioBps: Number(values[1]),
        cap: BigInt(values[2] as bigint),
      };
    }
    case 'sp_match': {
      const values = scValToNative(ev.value) as unknown[];
      return {
        ...base,
        type: 'sponsor_pool_matched',
        campaignId: BigInt(topics[1]),
        sponsor: String(topics[2]),
        donor: String(values[0]),
        donationAmount: BigInt(values[1] as bigint),
        matchedAmount: BigInt(values[2] as bigint),
      };
    }
    case 'sp_ret':
      return {
        ...base,
        type: 'sponsor_pool_returned',
        campaignId: BigInt(topics[1]),
        sponsor: String(topics[2]),
        amount: BigInt(scValToNative(ev.value) as bigint),
      };
    case 'proposed':
      return {
        ...base,
        type: 'milestone_proposed',
        campaignId: BigInt(topics[1]),
        index: Number(topics[2]),
        readyAt: BigInt(scValToNative(ev.value) as bigint),
      };
    case 'blocked':
      return {
        ...base,
        type: 'milestone_blocked',
        campaignId: BigInt(topics[1]),
        index: Number(topics[2]),
        blockedBy: String(scValToNative(ev.value)),
      };
    case 'finalized':
      return {
        ...base,
        type: 'milestone_finalized',
        campaignId: BigInt(topics[1]),
        index: Number(topics[2]),
      };
    case 'approved': {
      const values = asEventArray(data, ev.value);
      return {
        ...base,
        type: 'milestone_approved',
        campaignId: BigInt(topics[1]),
        index: Number(topics[2]),
        verifier: String(values[0]),
        approvalsCount: Number(values[1]),
        threshold: Number(values[2]),
      };
    }
    case 'ml_rej': {
      const values = asEventArray(data, ev.value);
      return {
        ...base,
        type: 'milestone_rejected',
        campaignId: BigInt(topics[1]),
        index: Number(topics[2]),
        verifier: String(values[0]),
        reason: Number(values[1]),
        detailsUri: String(values[2]),
      };
    }
    case 'claimed':
      return {
        ...base,
        type: 'claimed',
        campaignId: BigInt(topics[1]),
        amount: BigInt(scValToNative(ev.value) as bigint),
      };
    case 'paid':
      return {
        ...base,
        type: 'paid',
        campaignId: BigInt(topics[1]),
        recipient: String(topics[2]),
        amount: BigInt(scValToNative(ev.value) as bigint),
      };
    case 'tl_queue': {
      const eta = scValToNative(ev.value);
      if (typeof eta !== 'bigint') {
        throw new TypeError('tl_queue event must contain a u64 eta');
      }
      return { ...base, type: 'timelock_queued', actionId: BigInt(topics[1]), eta };
    }
    case 'tl_cancel':
      return { ...base, type: 'timelock_cancelled', actionId: BigInt(topics[1]) };
    case 'tl_exec':
      return { ...base, type: 'timelock_executed', actionId: BigInt(topics[1]) };
    default:
      return null;
  }
}

function asEventArray(data: unknown, value: rpc.Api.EventResponse['value']): unknown[] {
  if (Array.isArray(data)) return data;
  const native = scValToNative(value);
  return Array.isArray(native) ? native : [];
}

/** The contract's `Role` enum is a unit-variant enum, encoded as a `u32`
 * discriminant (Admin=0, VerifierManager=1, Slasher=2). A topic value may
 * arrive as that number, or defensively as a single-key object. */
const ROLE_NAMES: Record<number, string> = { 0: 'Admin', 1: 'VerifierManager', 2: 'Slasher' };

function roleName(value: unknown): string {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return ROLE_NAMES[value] ?? `Role(${value})`;
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const [name, ...others] = Object.keys(value);
    if (name !== undefined && others.length === 0) return name;
  }
  throw new TypeError(`cannot decode role: ${JSON.stringify(value)}`);
}
