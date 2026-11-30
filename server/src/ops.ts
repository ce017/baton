// The change log ("ops") behind backup mode: every write to a project is an operation with a
// hybrid logical clock stamp, so copies on the team's PCs and on Cloudflare can swap the ones
// they are missing and replay them in the same order. See docs/failover.md.

/** Who made an operation. Names are labels only; the server rebuilds them from its member list. */
export interface OpActor {
  userId: string;
  userName?: string;
  agentId?: string;
  agentName?: string;
  job?: string;
}

export interface Op {
  /** Random, unique per operation; new ids the operation makes are derived from it. */
  id: string;
  /** Hybrid logical clock stamp: sorts operations into one order across every copy. */
  hlc: string;
  /** Where it was first made: "cf" for Cloudflare, or a PC's node id. */
  origin: string;
  actor: OpActor;
  method: string;
  args: unknown[];
  /** Ids it created, in order (T-12, P-3, M-40): lets a replay remap them if they collide. */
  created?: string[];
  /** HMAC of the operation with its author's op key (operations uploaded from PCs only). */
  sig?: string;
}

// ---- Hybrid logical clock: "<wall ms, base36, 11 chars>.<counter, base36, 4 chars>.<node>".
// Sorting the strings sorts by time, then counter, then node.

const HLC_RE = /^([0-9a-z]{11})\.([0-9a-z]{4})\.([A-Za-z0-9_-]{1,40})$/;

export function isHlc(h: unknown): h is string {
  return typeof h === 'string' && HLC_RE.test(h);
}

export function hlcWall(h: string): number {
  const m = HLC_RE.exec(h);
  return m?.[1] ? Number.parseInt(m[1], 36) : 0;
}

function hlcCounter(h: string): number {
  const m = HLC_RE.exec(h);
  return m?.[2] ? Number.parseInt(m[2], 36) : 0;
}

export function hlcMake(wall: number, counter: number, node: string): string {
  return `${wall.toString(36).padStart(11, '0')}.${counter.toString(36).padStart(4, '0')}.${node}`;
}

/** The next stamp after `last` (ours or the newest we received), never behind the wall clock. */
export function hlcNext(last: string | null | undefined, node: string, now = Date.now()): string {
  const lw = last && isHlc(last) ? hlcWall(last) : 0;
  if (now > lw) return hlcMake(now, 0, node);
  return hlcMake(lw, hlcCounter(last as string) + 1, node);
}

export function hlcMax(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a > b ? a : b;
}

// ---- Deterministic ids: replaying an operation anywhere makes the same ids it made first.

/** 128-bit non-cryptographic hash (cyrb128) as 32 hex chars. The input carries the randomness. */
export function hash128(str: string): string {
  let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
  for (let i = 0; i < str.length; i++) {
    const k = str.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1, h2, h3, h4].map((h) => (h >>> 0).toString(16).padStart(8, '0')).join('');
}

/** A UUID-shaped id from an operation id and a counter. */
export function opUuid(opId: string, n: number): string {
  const h = hash128(`${opId}:${n}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ---- Signing: a PC signs the operations it uploads with its person's op key.

/** The exact text that is signed. Clients must build the same JSON. */
export function opSigningText(op: Op): string {
  const a = op.actor;
  return JSON.stringify([op.id, op.hlc, op.origin, a.userId, a.agentId ?? null, a.agentName ?? null, a.job ?? null, op.method, op.args, op.created ?? []]);
}

const enc = new TextEncoder();

function b64url(bytes: ArrayBuffer): string {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(key: string, text: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', k, enc.encode(text)));
}

/** A person's op key, derived from the server secret; only their own apps get it. */
export function opKeyFor(secret: string, userId: string): Promise<string> {
  return hmac(secret, `baton-op-v1:${userId}`);
}

export function signOp(opKey: string, op: Op): Promise<string> {
  return hmac(opKey, opSigningText(op));
}

export async function verifyOp(secret: string, op: Op): Promise<boolean> {
  if (typeof op.sig !== 'string' || !op.sig) return false;
  const want = await signOp(await opKeyFor(secret, op.actor.userId), op);
  if (want.length !== op.sig.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ op.sig.charCodeAt(i);
  return diff === 0;
}

/** Checks an uploaded operation's shape (not its signature). */
export function opShapeError(op: unknown): string | null {
  const o = op as Partial<Op> | null;
  if (!o || typeof o !== 'object') return 'not an object';
  if (typeof o.id !== 'string' || !/^[\w-]{8,64}$/.test(o.id)) return 'bad id';
  if (!isHlc(o.hlc)) return 'bad hlc';
  if (typeof o.origin !== 'string' || !/^[\w-]{1,40}$/.test(o.origin)) return 'bad origin';
  if (!o.actor || typeof o.actor.userId !== 'string' || !/^u_[\w-]{4,40}$/.test(o.actor.userId)) return 'bad actor';
  if (o.actor.agentId !== undefined && (typeof o.actor.agentId !== 'string' || !/^a_[\w-]{4,40}$/.test(o.actor.agentId))) return 'bad agent';
  if (typeof o.method !== 'string' || !Array.isArray(o.args)) return 'bad method or args';
  if (o.created !== undefined && (!Array.isArray(o.created) || o.created.some((c) => typeof c !== 'string'))) return 'bad created';
  return null;
}

/** Rewrites ids a replay remapped (T-41 → T-44) inside an operation's arguments. */
export function remapArgs(args: unknown[], remap: Map<string, string>): unknown[] {
  if (!remap.size) return args;
  return JSON.parse(JSON.stringify(args).replace(/\b[TPM]-\d+\b/g, (m) => remap.get(m) ?? m)) as unknown[];
}
