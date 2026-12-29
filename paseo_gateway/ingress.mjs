/**
 * The add-on's page in Home Assistant (owner 16/12/2026: the test switch "Pretend Paseo is down"; design
 * docs/superpowers/specs/2026-12-16-gateway-no-lease-design.md "Test switch"). Home Assistant ingress — the add-on's
 * "Open Web UI", behind Home Assistant's own login — so no port is open on the office network: only Home Assistant's
 * Supervisor (its ingress proxy, always 172.30.32.2 on the hassio network) is answered; anything else gets 403.
 *
 * One small page (plain HTML + fetch, phone width, light and dark): the switch, since when, key saves waiting, events
 * waiting, messages refused (NACKed) so far. The switch itself lives in the brain (whatsapp-service paseo-down-switch.js):
 * `brain` reaches it on 127.0.0.1 with the launcher's own token (main.mjs).
 *
 * 1.2.0 (owner 29/12/2026): the businesses on this gateway, each with its state, numbers and gateway version. Only shown:
 * they are added and removed in Paseo (Platform → WhatsApp Connectors), never here. The page says both versions: this
 * app's own (the one Home Assistant shows) and each business's gateway version (updated from Paseo).
 *
 *   createIngress({ brain: { state(), set(on) }, businesses(), log, peers }) → http.Server (not listening yet)
 *   fromSupervisor(address) → boolean           the request's peer is the Supervisor's ingress proxy        (pure)
 *   INGRESS_PORT, SUPERVISOR_ADDRESS
 * Routes (relative: Home Assistant serves the page under its own /api/hassio_ingress/<token>/ path):
 *   GET /            the page          GET state → the switch's state      POST state { on: true | false } → the state
 *   GET businesses → { list: [{ name, state: 'ok' | 'starting' | 'stopped', version, numbersUp, numbersTotal }] }
 */
import http from 'node:http';
import { APP_VERSION } from './businesses.mjs';

export const INGRESS_PORT = 8099;
export const SUPERVISOR_ADDRESS = '172.30.32.2';

export function fromSupervisor(address, peers = [SUPERVISOR_ADDRESS]) {
  const a = String(address || '').replace(/^::ffff:/, '');
  return peers.includes(a);
}

const MAX_BODY = 1024;

export function createIngress({ brain, businesses = async () => [], log = () => {}, peers = [SUPERVISOR_ADDRESS] } = {}) {
  return http.createServer(async (req, res) => {
    const send = (code, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (!fromSupervisor(req.socket.remoteAddress, peers)) return send(403, { error: 'only through Home Assistant' });
    const path = new URL(req.url, 'http://x').pathname;
    try {
      if (req.method === 'GET' && (path === '/' || path === '')) return send(200, PAGE, 'text/html; charset=utf-8');
      if (req.method === 'GET' && path === '/businesses') return send(200, { list: await businesses() });
      if (req.method === 'GET' && path === '/state') return send(200, await brain.state());
      if (req.method === 'POST' && path === '/state') {
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > MAX_BODY) return send(413, { error: 'too big' }); }
        let on;
        try { on = JSON.parse(raw || '{}').on; } catch { on = undefined; }
        if (typeof on !== 'boolean') return send(400, { error: 'on: true | false' });
        const st = await brain.set(on);
        log(`test switch "Pretend Paseo is down" ${on ? 'ON' : 'OFF'} (the add-on page)`);
        return send(200, st);
      }
      send(404, { error: 'unknown' });
    } catch (err) {
      send(502, { error: `the gateway did not answer: ${err.message}` });
    }
  });
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Paseo gateway</title>
<style>
  :root { --bg: #f6f5f2; --card: #fff; --ink: #1d1d1b; --muted: #6b6a66; --line: #e4e2dc; --on: #c2410c; --off: #15803d; --knob: #fff; --track: #cfccc4; }
  @media (prefers-color-scheme: dark) { :root { --bg: #151514; --card: #1f1f1d; --ink: #f1efe9; --muted: #a3a19a; --line: #34332f; --on: #fb923c; --off: #4ade80; --knob: #f1efe9; --track: #4a4944; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 560px; margin: 0 auto; padding: 24px 16px 48px; }
  h1 { font-size: 1.25rem; margin: 0 0 4px; }
  .lead { color: var(--muted); margin: 0 0 20px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 18px; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
  .title { font-weight: 600; }
  .status { margin-top: 4px; color: var(--muted); font-size: .92rem; }
  .status.on { color: var(--on); }
  .switch { position: relative; width: 56px; height: 32px; flex: none; }
  .switch input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; }
  .track { position: absolute; inset: 0; border-radius: 16px; background: var(--track); transition: background .2s; pointer-events: none; }
  .track::after { content: ""; position: absolute; top: 3px; left: 3px; width: 26px; height: 26px; border-radius: 50%; background: var(--knob); transition: transform .2s; box-shadow: 0 1px 2px rgba(0,0,0,.25); }
  .switch input:checked + .track { background: var(--on); }
  .switch input:checked + .track::after { transform: translateX(24px); }
  .switch input:focus-visible + .track { outline: 2px solid var(--ink); outline-offset: 2px; }
  dl { display: grid; grid-template-columns: 1fr auto; gap: 10px 16px; margin: 18px 0 0; padding-top: 16px; border-top: 1px solid var(--line); }
  dt { color: var(--muted); } dd { margin: 0; font-variant-numeric: tabular-nums; text-align: right; font-weight: 600; }
  .note { color: var(--muted); font-size: .88rem; margin-top: 16px; }
  ul { list-style: none; margin: 10px 0 0; padding: 0; }
  li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 12px; padding: 12px 0; border-top: 1px solid var(--line); }
  li:last-child { padding-bottom: 0; }
  li b { flex: 1 1 auto; overflow-wrap: anywhere; }
  li small { flex: 1 0 100%; color: var(--muted); font-size: .88rem; font-variant-numeric: tabular-nums; }
  .ok { color: var(--off); } .bad { color: var(--on); }
  .card + .card { margin-top: 16px; }
  .err { color: var(--on); font-size: .9rem; margin-top: 12px; min-height: 1.2em; }
  @media (prefers-reduced-motion: reduce) { .track, .track::after { transition: none; } }
</style>
</head>
<body>
<main>
  <h1>Paseo gateway</h1>
  <p class="lead">Runs WhatsApp for the businesses below. They are added and managed in Paseo.</p>
  <section class="card">
    <div class="title">Businesses on this gateway</div>
    <ul id="list"><li>Reading…</li></ul>
  </section>
  <section class="card">
    <div class="row">
      <div>
        <div class="title" id="label">Pretend Paseo is down</div>
        <div class="status" id="status">Reading…</div>
      </div>
      <label class="switch"><input type="checkbox" id="sw" role="switch" aria-labelledby="label" disabled><span class="track"></span></label>
    </div>
    <dl>
      <dt>Key saves waiting</dt><dd id="saves">–</dd>
      <dt>Events waiting</dt><dd id="events">–</dd>
      <dt>Messages refused (WhatsApp sends them again)</dt><dd id="refused">–</dd>
    </dl>
    <div class="err" id="err" role="status"></div>
  </section>
  <p class="note">On: nothing reaches Paseo, as in a real outage. WhatsApp keeps running; key saves and events wait here and go through when you switch it off. It switches itself off after 2 hours.</p>
  <p class="note">App version ${APP_VERSION}: this is the version Home Assistant shows. The WhatsApp version above is updated by Paseo, on its own.</p>
</main>
<script>
  const $ = (id) => document.getElementById(id);
  const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  let busy = false;
  function show(s) {
    $('sw').checked = !!s.on; $('sw').disabled = false;
    $('status').className = 'status' + (s.on ? ' on' : '');
    $('status').textContent = s.on ? 'On since ' + time(s.since) + ' · switches off at ' + time(s.until) : 'Off · Paseo is reached normally';
    $('saves').textContent = s.keySavesWaiting ?? '–';
    $('events').textContent = s.eventsWaiting ?? '–';
    $('refused').textContent = s.refused ?? '–';
  }
  async function call(method, body) {
    const r = await fetch('state', { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
    return j;
  }
  async function load() {
    if (busy) return;
    try { show(await call('GET')); $('err').textContent = ''; } catch (e) { $('err').textContent = e.message; }
  }
  $('sw').addEventListener('change', async (ev) => {
    busy = true; $('sw').disabled = true;
    try { show(await call('POST', { on: ev.target.checked })); $('err').textContent = ''; }
    catch (e) { ev.target.checked = !ev.target.checked; $('err').textContent = e.message; $('sw').disabled = false; }
    busy = false;
  });
  const words = { ok: ['Running', 'ok'], starting: ['Not ready yet', 'bad'], stopped: ['Not running', 'bad'] };
  async function who() {
    try {
      const r = await fetch('businesses'); if (!r.ok) return;
      const rows = (await r.json()).list.map((b) => {
        const li = document.createElement('li'); const add = (tag, text, cls) => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; li.append(e); };
        const [text, cls] = words[b.state] || words.stopped;
        add('b', b.name); add('span', text, cls);
        if (b.version) add('small', (b.numbersUp ?? 0) + ' of ' + (b.numbersTotal ?? 0) + ' WhatsApp numbers connected · WhatsApp version ' + b.version);
        return li;
      });
      $('list').replaceChildren(...rows);
    } catch { /* the next one */ }
  }
  load(); setInterval(load, 3000);
  who(); setInterval(who, 5000);
</script>
</body>
</html>
`;
