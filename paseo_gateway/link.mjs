/**
 * The add-on launcher's link to Paseo's Box API (rescue core; used by main.mjs, tested from crm-app against the real
 * API: crm-app/lib/box-api/box-api.test.js "a box restarts"). Every request signed with the box key and this start's id.
 *
 *   makeCall({ api, privatePem, publicKey, boot, fetchImpl }) → call(method, path, { json, raw, timeoutMs })
 *   enrolBody({ publicKey, tunnelKey, hostKey, serial, model }) → body for POST /enroll
 *   connectBox({ call, enrol, version, log, sleep, unknownMs }) → the /hello answer
 *     A NEW start says /hello first (it makes this start the current one; any other call from a start Paseo doesn't
 *     know yet is refused as stale). Unknown box → it enrols itself and waits to be assigned (asked again every
 *     unknownMs: 10 s for another business on this gateway, whose keys slot 0 is registering); another start still
 *     talking (a restart within 45 s, or a copy) → it asks again every 15 s; Paseo away → every 60 s.
 */
import { signRequest } from './box-sign.js';

export function makeCall({ api, privatePem, publicKey, boot, fetchImpl = (...a) => fetch(...a) }) {
  const base = String(api).replace(/\/+$/, '');
  return async function call(method, p, { json, raw = false, timeoutMs = 30_000, signed = true } = {}) {
    const u = new URL(`${base}${p}`);
    const body = json !== undefined ? Buffer.from(JSON.stringify(json)) : null;
    const headers = { ...(signed ? signRequest({ privatePem, publicKey, method, path: u.pathname + u.search, body }) : {}), 'X-Box-Boot': boot, ...(body ? { 'Content-Type': 'application/json' } : {}) };
    const resp = await fetchImpl(u, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    if (!resp.ok) { const j = await resp.json().catch(() => ({})); throw Object.assign(new Error(`Paseo answered ${resp.status}${j.code ? ` (${j.code})` : ''}`), { status: resp.status, code: j.code || null }); }
    return raw ? resp : resp.json();
  };
}

export async function connectBox({ call, enrol, version = 'launcher', boot, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), unknownMs = 60_000 }) {
  for (;;) {
    let wait = 60_000;
    try {
      return await call('POST', '/hello', { json: { bootId: boot, version } });
    } catch (err) {
      if (err.status === 401) { wait = unknownMs; const r = await enrol().catch((e) => ({ error: e.message })); log(r?.state ? `shown in Platform (${r.state}): waiting to be assigned` : `could not show itself to Paseo yet (${r?.error || 'no answer'})`); }
      else if (err.code === 'pending') log('waiting to be assigned in Platform → WhatsApp Connectors');
      else if (err.code === 'clash' || err.code === 'stale_boot') { wait = 15_000; log('another start of this box was heard less than a minute ago: asking again'); }
      else log(`Paseo not reachable yet (${err.message})`);
    }
    await sleep(wait);
  }
}
