/**
 * Cloudflare port of the matter access grant lifecycle (create, accept, revoke).
 *
 * This is NOT a new access model. It calls the same database functions as the Node service in
 * api/services/professionalMatterAccess.ts (contract v4, create_navigator_matter_access_lifecycle_recipient_v4.sql),
 * and every authorization decision is taken by those functions. This file only:
 *   - refuses malformed input before any database call,
 *   - creates the raw invitation token here, returns it once, and sends only its SHA-256 digest,
 *   - refuses to run unless the database reports the exact contract version,
 *   - maps database error codes to fixed, non-leaking HTTP errors.
 *
 * Identity comes from the caller (a verified Firebase uid and, for acceptance, a verified email). Nothing here
 * accepts an identity from a request body.
 */
import { canonicalRecipientEmail } from '../../api/services/recipientEmail';
import { trimCharacters } from '../../shared/linearText';

export const ACCESS_LIFECYCLE_CONTRACT = 'navigator_matter_access_lifecycle_v4';

/** Calls a PostgREST RPC. Throws RpcError when the database answers with an error. */
export type RpcFn = (name: string, body: Record<string, unknown>) => Promise<unknown>;

export class RpcError extends Error {
  constructor(readonly message: string) { super(message); }
}

export class MatterAccessError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RAW_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface MatterAccessGrant {
  id: string;
  matterId: string;
  status: string;
  expiresAt: string;
  recipientEmail: string;
}

function toGrant(row: any): MatterAccessGrant {
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    status: String(row.status),
    expiresAt: String(row.expires_at),
    recipientEmail: String(row.recipient_email),
  };
}

export function sha256Hex(text: string): Promise<string> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then((buf) =>
    Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join(''),
  );
}

function newRawToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return trimCharacters(btoa(binary).replace(/\+/g, '-').replace(/\//g, '_'), '=', { end: true });
}

/** Refuses to continue unless the database reports exactly the contract version this code was written for. */
async function requireContract(rpc: RpcFn): Promise<void> {
  let answer: unknown;
  try {
    answer = await rpc('navigator_matter_access_lifecycle_contract_v4', {});
  } catch {
    throw new MatterAccessError(503, 'ACCESS_CONTRACT_UNAVAILABLE');
  }
  if (answer !== ACCESS_LIFECYCLE_CONTRACT) throw new MatterAccessError(503, 'ACCESS_CONTRACT_UNAVAILABLE');
}

/** Maps a database error message to a fixed HTTP error. Raw database text never leaves this module. */
function mapDatabaseError(error: unknown, codes: Record<string, [number, string]>, fallback: [number, string]): MatterAccessError {
  const message = error instanceof RpcError ? error.message : '';
  for (const [needle, [status, code]] of Object.entries(codes)) {
    if (message.includes(needle)) return new MatterAccessError(status, code);
  }
  return new MatterAccessError(fallback[0], fallback[1]);
}

export interface CreatedGrant {
  grant: MatterAccessGrant;
  /** Returned to the owner once. Only its digest is stored. */
  rawToken: string;
}

export async function createMatterGrant(
  rpc: RpcFn,
  input: { firebaseUid: string; matterId: string; recipientEmail: unknown; expiresInDays?: unknown },
): Promise<CreatedGrant> {
  if (!UUID.test(input.matterId)) throw new MatterAccessError(400, 'INVALID_MATTER_ID');
  const days = input.expiresInDays === undefined ? 7 : input.expiresInDays;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365) {
    throw new MatterAccessError(400, 'INVALID_EXPIRY');
  }
  const recipient = canonicalRecipientEmail(input.recipientEmail);
  if (!recipient) throw new MatterAccessError(400, 'INVALID_RECIPIENT');

  await requireContract(rpc);
  const rawToken = newRawToken();
  const digest = await sha256Hex(rawToken);

  let data: any;
  try {
    data = await rpc('create_recipient_bound_matter_grant', {
      p_firebase_uid: input.firebaseUid,
      p_matter_id: input.matterId,
      p_token_digest: digest,
      p_expires_in_days: days,
      p_recipient_email: recipient,
    });
  } catch (error) {
    throw mapDatabaseError(error,
      { NOT_OWNER: [403, 'NOT_OWNER'], ACCOUNT_UNAVAILABLE: [403, 'ACCOUNT_UNAVAILABLE'], INVALID_RECIPIENT: [400, 'INVALID_RECIPIENT'] },
      [500, 'GRANT_CREATE_FAILED']);
  }
  if (!data || typeof data.id !== 'string' || data.status !== 'PENDING'
      || String(data.matter_id).toLowerCase() !== input.matterId.toLowerCase() || data.recipient_email !== recipient) {
    throw new MatterAccessError(500, 'GRANT_CREATE_FAILED');
  }
  return { grant: toGrant(data), rawToken };
}

export interface VerifiedClaims { uid: string; email: string | null; emailVerified: boolean }

export async function acceptMatterGrant(
  rpc: RpcFn,
  input: { rawToken: unknown; claims: VerifiedClaims },
): Promise<{ matterId: string }> {
  // A caller without a verified email is refused before any database call, as in the Node service.
  const email = canonicalRecipientEmail(input.claims.email);
  if (input.claims.emailVerified !== true || !email) throw new MatterAccessError(403, 'EMAIL_NOT_VERIFIED');
  if (typeof input.rawToken !== 'string' || !RAW_TOKEN.test(input.rawToken)) throw new MatterAccessError(400, 'INVALID_TOKEN');

  await requireContract(rpc);
  const digest = await sha256Hex(input.rawToken);

  let data: any;
  try {
    data = await rpc('accept_recipient_bound_matter_grant', {
      p_firebase_uid: input.claims.uid,
      p_token_digest: digest,
      p_verified_email: email,
      p_email_verified: true,
    });
  } catch (error) {
    throw mapDatabaseError(error, {
      INVALID_TOKEN: [400, 'INVALID_TOKEN'],
      INVALID_STATE: [409, 'INVITATION_NOT_PENDING'],
      EXPIRED_TOKEN: [410, 'INVITATION_EXPIRED'],
      OWNER_CANNOT_ACCEPT: [403, 'OWNER_CANNOT_ACCEPT'],
      ACCOUNT_UNAVAILABLE: [403, 'ACCOUNT_UNAVAILABLE'],
      EMAIL_NOT_VERIFIED: [403, 'EMAIL_NOT_VERIFIED'],
    }, [500, 'ACCEPT_FAILED']);
  }
  if (data?.outcome === 'EXPIRED') throw new MatterAccessError(410, 'INVITATION_EXPIRED');
  if (data?.outcome !== 'ACCEPTED' || typeof data.matter_id !== 'string' || !data.matter_id) {
    throw new MatterAccessError(500, 'ACCEPT_FAILED');
  }
  return { matterId: data.matter_id };
}

export async function revokeMatterGrant(
  rpc: RpcFn,
  input: { firebaseUid: string; grantId: string },
): Promise<{ membershipRemoved: boolean }> {
  if (!UUID.test(input.grantId)) throw new MatterAccessError(400, 'INVALID_GRANT_ID');
  const grantId = input.grantId.toLowerCase();

  await requireContract(rpc);
  let data: any;
  try {
    data = await rpc('revoke_matter_grant', { p_firebase_uid: input.firebaseUid, p_grant_id: grantId });
  } catch (error) {
    throw mapDatabaseError(error,
      { GRANT_NOT_FOUND: [404, 'GRANT_NOT_FOUND'], NOT_OWNER: [403, 'NOT_OWNER'], ACCOUNT_UNAVAILABLE: [403, 'ACCOUNT_UNAVAILABLE'] },
      [500, 'REVOKE_FAILED']);
  }
  if (!data || data.grant_id !== grantId || data.status !== 'REVOKED' || typeof data.membership_removed !== 'boolean') {
    throw new MatterAccessError(500, 'REVOKE_FAILED');
  }
  return { membershipRemoved: data.membership_removed };
}

export interface MatterAccessEventPage {
  scope: 'MATTER' | 'SELF';
  events: unknown[];
}

/**
 * Reads the access event log through the database's least-privilege reader (list_matter_access_events).
 * The OWNER sees every event of the matter; a REVIEWER sees only events about itself; anyone else is refused.
 * That scoping happens in the database, so this function passes the caller's uid and nothing more.
 */
export async function listMatterAccessEvents(
  rpc: RpcFn,
  input: { firebaseUid: string; matterId: string; afterSequence: number; limit: number },
): Promise<MatterAccessEventPage> {
  if (!UUID.test(input.matterId)) throw new MatterAccessError(400, 'INVALID_MATTER_ID');
  if (!Number.isSafeInteger(input.afterSequence) || input.afterSequence < 0) throw new MatterAccessError(400, 'INVALID_CURSOR');
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 200) throw new MatterAccessError(400, 'INVALID_LIMIT');

  await requireContract(rpc);
  let data: any;
  try {
    data = await rpc('list_matter_access_events', {
      p_firebase_uid: input.firebaseUid,
      p_matter_id: input.matterId.toLowerCase(),
      p_after_sequence: input.afterSequence,
      p_limit: input.limit,
    });
  } catch (error) {
    throw mapDatabaseError(error, { NOT_AUTHORIZED: [403, 'NOT_AUTHORIZED'], INVALID_REQUEST: [400, 'INVALID_REQUEST'] },
      [500, 'EVENTS_READ_FAILED']);
  }
  if (!data || (data.scope !== 'MATTER' && data.scope !== 'SELF') || !Array.isArray(data.events)) {
    throw new MatterAccessError(500, 'EVENTS_READ_FAILED');
  }
  return { scope: data.scope, events: data.events };
}
