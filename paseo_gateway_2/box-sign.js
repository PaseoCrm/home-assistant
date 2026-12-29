/**
 * The Box API's signatures (WhatsApp gateway in the office, owner 13/12/2026; design
 * docs/superpowers/specs/2026-12-13-whatsapp-brain-in-office-design.md §3). THE one rule for both ends: this file is
 * copied byte for byte to whatsapp-service/box-sign.js (guarded by crm-app/lib/box-api/sign-copy.test.js) — change it
 * here, then `cp crm-app/lib/box-api/sign.js whatsapp-service/box-sign.js`.
 *
 * A box has its own Ed25519 key (made on the box, never leaves it). Every request it makes carries:
 *   X-Box-Key    the key's fingerprint ('SHA256:<base64, no padding>')
 *   X-Box-Time   the box's clock, ms since 1970 (the server allows ±MAX_SKEW_MS)
 *   X-Box-Nonce  32 hex characters, never used twice (the server remembers each one: a copied request is refused)
 *   X-Box-Sig    the Ed25519 signature (base64) of canonical(method, path with query, time, nonce, body)
 *
 *   newBoxKey() → { publicKey: 'ed25519:<b64 32 bytes>', privatePem }     (Node's crypto; the box's first start)
 *   publicOf(privatePem) → 'ed25519:<b64>'        fingerprintOf('ed25519:<b64>') → 'SHA256:…' | null
 *   cleanBoxKey(v) → 'ed25519:<b64>' | null       (exactly 32 bytes)
 *   canonical({ method, path, time, nonce, body }) → string
 *   signRequest({ privatePem, publicKey, method, path, body, now, nonce }) → headers
 *   verifyRequest({ publicKey, headers, method, path, body, now }) → { ok, nonce, time } | { ok: false, why }
 */
import crypto from 'node:crypto';

export const MAX_SKEW_MS = 60_000;
const PREFIX = 'ed25519:';
const SPKI_HEAD = Buffer.from('302a300506032b6570032100', 'hex'); // DER head of an Ed25519 public key (RFC 8410)
const NONCE = /^[0-9a-f]{32}$/;

export function cleanBoxKey(v) {
  const s = String(v ?? '').trim();
  if (!s.startsWith(PREFIX)) return null;
  const b64 = s.slice(PREFIX.length);
  if (!/^[A-Za-z0-9+/]{43}=$/.test(b64)) return null;
  const raw = Buffer.from(b64, 'base64');
  return raw.length === 32 ? `${PREFIX}${raw.toString('base64')}` : null;
}

export function fingerprintOf(boxKey) {
  const k = cleanBoxKey(boxKey);
  if (!k) return null;
  const raw = Buffer.from(k.slice(PREFIX.length), 'base64');
  return `SHA256:${crypto.createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')}`;
}

const publicKeyObject = (boxKey) => crypto.createPublicKey({ key: Buffer.concat([SPKI_HEAD, Buffer.from(boxKey.slice(PREFIX.length), 'base64')]), format: 'der', type: 'spki' });

export function publicOf(privatePem) {
  const der = crypto.createPublicKey(crypto.createPrivateKey(privatePem)).export({ format: 'der', type: 'spki' });
  return `${PREFIX}${der.subarray(der.length - 32).toString('base64')}`;
}

export function newBoxKey() {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  return { publicKey: publicOf(privatePem), privatePem };
}

const bodyHash = (body) => crypto.createHash('sha256').update(body == null ? Buffer.alloc(0) : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)))).digest('hex');

export function canonical({ method, path, time, nonce, body }) {
  return ['paseo-box-v1', String(method).toUpperCase(), String(path), String(time), String(nonce), bodyHash(body)].join('\n');
}

export function signRequest({ privatePem, publicKey, method, path, body = null, now = Date.now(), nonce = crypto.randomBytes(16).toString('hex') }) {
  const time = String(Math.floor(now));
  const sig = crypto.sign(null, Buffer.from(canonical({ method, path, time, nonce, body })), crypto.createPrivateKey(privatePem));
  return { 'X-Box-Key': fingerprintOf(publicKey), 'X-Box-Time': time, 'X-Box-Nonce': nonce, 'X-Box-Sig': sig.toString('base64') };
}

/** headers: lower-case names (Node's req.headers). */
export function verifyRequest({ publicKey, headers, method, path, body = null, now = Date.now() }) {
  const k = cleanBoxKey(publicKey);
  if (!k) return { ok: false, why: 'no key' };
  const time = String(headers['x-box-time'] || '');
  const nonce = String(headers['x-box-nonce'] || '');
  const sig = String(headers['x-box-sig'] || '');
  if (!/^\d{12,14}$/.test(time)) return { ok: false, why: 'no time' };
  if (Math.abs(now - Number(time)) > MAX_SKEW_MS) return { ok: false, why: 'clock' };
  if (!NONCE.test(nonce)) return { ok: false, why: 'no nonce' };
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sig)) return { ok: false, why: 'no signature' };
  let good = false;
  try { good = crypto.verify(null, Buffer.from(canonical({ method, path, time, nonce, body })), publicKeyObject(k), Buffer.from(sig, 'base64')); } catch { good = false; }
  return good ? { ok: true, nonce, time: Number(time) } : { ok: false, why: 'signature' };
}
