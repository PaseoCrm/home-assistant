/**
 * The Paseo WhatsApp gateway add-on's main process (Home Assistant; design §8 "One software, two ways to run it").
 * run.sh prepares the keys and the tunnel, then runs this: the launcher (./launcher.mjs, the rescue core) with its link
 * to Paseo's Box API, the brain (the WhatsApp gateway version it runs), the update check every 10 minutes, the support
 * console's local answers, and the add-on's page in Home Assistant (ingress.mjs: the test switch "Pretend Paseo is
 * down", which lives in the brain). Only short lines go to the add-on's log (Home Assistant keeps it on its disk): never
 * a message, a phone number or a key.
 * One of these runs per business on the gateway (supervisor.mjs). Slot 0, the device's own business, also asks Paseo every
 * minute which other businesses belong here (businesses.mjs) and serves the page in Home Assistant.
 * The host facts (UPS, disk) go to Paseo with the brain's link heartbeat once a server takes them there (the brain's
 * /box-health says healthOnLink; it reads them from /host here); until then — an older brain or server — POST /host
 * every minute, as before.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createLauncher, CHECK_MS, writeAtomic } from './launcher.mjs';
import { signRequest, publicOf } from './box-sign.js';
import { makeCall, connectBox } from './link.mjs';
import { createIngress, INGRESS_PORT } from './ingress.mjs';
import { APP_VERSION, portsOf, readBusinesses, syncBusinesses, takeTurn } from './businesses.mjs';

const DATA = process.env.PASEO_DATA_DIR || '/data';
const ACCESS = process.env.PASEO_ACCESS_DIR || '/etc/paseo-access';
const API = String(process.env.BOX_API_URL || '').replace(/\/+$/, '');
const KEY = fs.readFileSync(`${DATA}/box_key.pem`, 'utf8');
const PUB = publicOf(KEY);
const BOOT = process.env.BOX_BOOT_ID || `b${crypto.randomBytes(8).toString('hex')}`;
process.env.BOX_BOOT_ID = BOOT; // the brain uses the same start id (the Box API sees one start of this box)
const SLOT = Number(process.env.PASEO_SLOT) || 0;
const PORTS = portsOf(SLOT);
let ownName = 'this gateway'; // the device's own name in Paseo (its principal: box:<name>), for the page
const log = (l) => console.log(`[paseo-gateway${process.env.PASEO_NAME ? ` ${process.env.PASEO_NAME}` : ''}] ${new Date().toISOString().slice(0, 19)} ${l}`);

const call = makeCall({ api: API, privatePem: KEY, publicKey: PUB, boot: BOOT });
const api = {
  release: (arch) => call('GET', `/release?arch=${arch}`),
  download: async (version, arch, file) => {
    const resp = await call('GET', `/release/${encodeURIComponent(version)}/${arch}`, { raw: true, timeoutMs: 15 * 60e3 });
    await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(file, { mode: 0o600 }));
  },
  report: (r) => call('POST', '/updater', { json: r }),
  access: () => call('GET', '/access'),
};

/** What this box's sshd trusts, from Paseo (remote access): the control key, the shell CA (or none), the principal. */
const KEYLINE = /^ssh-ed25519 [A-Za-z0-9+/=]{60,80}( [^\n]{0,100})?$/;
async function syncAccess() {
  const a = await api.access();
  // Where the tunnel lands (one DNS name, the servers' host keys — over HTTPS) and this box's port (plug-and-play).
  const tn = await (await fetch(`${API}/tunnel`, { signal: AbortSignal.timeout(15_000) })).json();
  if (/^18\d{3}$/.test(String(a.tunnelPort)) && /^[A-Za-z0-9.-]{1,253}$/.test(tn.host || '') && Array.isArray(tn.hostKeys) && tn.hostKeys.length) {
    await writeAtomic(`${DATA}/ssh/known_hosts`, tn.hostKeys.filter((k) => KEYLINE.test(k)).map((k) => `paseo-tunnel ${k}`).join('\n') + '\n');
    await writeAtomic(`${DATA}/ssh/tunnel.env`, `TUNNEL_HOST=${tn.host}\nTUNNEL_SSH_PORT=${Number(tn.port) || 22}\nTUNNEL_PORT=${Number(a.tunnelPort)}\n`);
  }
  const ctl = KEYLINE.test(a.controlKey || '') ? `restrict ${a.controlKey.split(' ').slice(0, 2).join(' ')} paseo-control\n` : '';
  const ca = KEYLINE.test(a.shellCa || '') ? `${a.shellCa.split(' ').slice(0, 2).join(' ')} paseo-shell-ca\n` : '';
  const principal = /^box:[a-z0-9-]{3,40}$/.test(a.principal || '') ? `${a.principal}\n` : '';
  if (principal) ownName = principal.trim().slice(4);
  await fsp.mkdir(ACCESS, { recursive: true, mode: 0o755 });
  for (const [f, text] of [['control_keys', ctl], ['shell_ca.pub', ca], ['shell_principals', principal]]) {
    await writeAtomic(`${ACCESS}/${f}`, text);
    await fsp.chmod(`${ACCESS}/${f}`, 0o644); // sshd reads them as the user logging in
  }
}

/** The console's network test: can this line reach WhatsApp and Paseo, from which address, how fast. */
async function nettest() {
  const tcp = (host, port) => new Promise((resolve) => {
    const t0 = Date.now(); const s = net.connect({ host, port, timeout: 5000 });
    s.once('connect', () => { s.destroy(); resolve({ host, ok: true, ms: Date.now() - t0 }); });
    s.once('timeout', () => { s.destroy(); resolve({ host, ok: false }); });
    s.once('error', () => resolve({ host, ok: false }));
  });
  const [wa, wa2, paseo] = await Promise.all([tcp('web.whatsapp.com', 443), tcp('g.whatsapp.net', 443), tcp(new URL(API).hostname, 443)]);
  let exitIp = null; try { exitIp = (await (await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(5000) })).text()).trim(); } catch { /* none */ }
  let mbps = null;
  try {
    const t0 = Date.now(); const r = await call('GET', '/speedtest', { raw: true }); const n = (await r.arrayBuffer()).byteLength;
    mbps = Math.round(((n * 8) / ((Date.now() - t0) / 1000) / 1e6) * 10) / 10;
  } catch { /* none */ }
  return { whatsapp: [wa, wa2], paseo, exitIp, downloadMbps: mbps };
}

/** Plug-and-play: a box Paseo doesn't know yet shows itself in Platform (nothing typed). */
async function enrol() {
  // Another business on this gateway: Platform made its row and slot 0 registers its keys, so it never shows itself.
  if (SLOT) return { state: 'its keys are being registered' };
  const serial = (() => { for (const f of ['/proc/device-tree/serial-number', '/etc/machine-id']) { try { return fs.readFileSync(f, 'utf8').replace(/\0/g, '').trim().slice(0, 64); } catch { /* next */ } } return null; })();
  const body = { boxKey: PUB, tunnelKey: fs.readFileSync(`${DATA}/ssh/id_ed25519.pub`, 'utf8').trim(), hostKey: fs.readFileSync(`${DATA}/ssh/ssh_host_ed25519_key.pub`, 'utf8').trim(),
    kind: 'ha', serial, model: `Home Assistant ${process.arch}` };
  const raw = Buffer.from(JSON.stringify(body));
  const u = new URL(`${API}/enroll`);
  return fetch(u, { method: 'POST', body: raw, headers: { ...signRequest({ privatePem: KEY, publicKey: PUB, method: 'POST', path: u.pathname, body: raw }), 'Content-Type': 'application/json' } }).then((x) => x.json());
}

/** The UPS through Network UPS Tools (the PASEO_NUT server, e.g. Home Assistant's NUT add-on): mains / battery / low. */
async function upsState() {
  const target = process.env.PASEO_NUT; if (!target) return null;
  const [host, port] = target.split(':');
  return new Promise((resolve) => {
    let buf = ''; let asked = false; const s = net.connect({ host, port: Number(port) || 3493, timeout: 5000 });
    s.on('connect', () => s.write('LIST UPS\n'));
    s.on('data', (d) => {
      buf += d;
      const name = /\nUPS (\S+) /.exec(`\n${buf}`)?.[1];
      if (name && !asked && buf.includes('END LIST UPS')) { asked = true; s.write(`GET VAR ${name} ups.status\n`); }
      const st = /VAR \S+ ups\.status "([^"]*)"/.exec(buf)?.[1];
      if (st) { s.end(); resolve(/LB/.test(st) ? 'low' : /OB/.test(st) ? 'battery' : 'mains'); }
    });
    s.on('timeout', () => { s.destroy(); resolve(null); }); s.on('error', () => resolve(null));
  });
}

async function hostFacts() {
  const facts = {};
  try { const st = await fsp.statfs(DATA); facts.diskFreeMb = Math.round((st.bavail * st.bsize) / 1048576); } catch { /* none */ }
  return facts;
}
/** Today's POST /host body (the brain sends the same with its link heartbeat). */
async function hostReport() { const f = await hostFacts(); return { ups: await upsState(), diskFreeMb: f.diskFreeMb ?? null, ssdWearPct: null }; }

const launcher = createLauncher({ data: DATA, api, log, brainPort: PORTS.brain, consolePort: PORTS.console, sshPort: PORTS.ssh, callsDir: process.env.GATEWAY_CALLS_DIR || null, takeTurn,
  ...(process.env.PASEO_LOCAL_TOKEN ? { localToken: process.env.PASEO_LOCAL_TOKEN } : {}) });
await launcher.init();
// THIS start says hello first (else every other call is refused as a stale start), enrolling if Paseo doesn't know it.
await connectBox({ call, enrol, boot: BOOT, log, ...(SLOT ? { unknownMs: 10_000 } : {}) });
await launcher.flushReports().catch((err) => log(`reports not sent yet: ${err.message}`));
await syncAccess().catch((err) => log(`remote access keys not read yet: ${err.message}`));
launcher.serveConsole(PORTS.console, {
  status: hostFacts, '/nettest': () => nettest(), '/host': () => hostReport(),
  '/access': async () => { await syncAccess(); return { ok: true }; },
  // Restart THIS add-on through the Supervisor (never the Home Assistant host): the token is in the launcher's env only.
  '/reboot': async () => {
    // One of several: only this business starts again (supervisor.mjs starts it), the others carry on.
    if (SLOT) { setTimeout(() => process.kill(process.pid, 'SIGTERM'), 500); return { ok: true, text: 'restarting this business on the gateway (about a minute without WhatsApp)' }; }
    const token = process.env.SUPERVISOR_TOKEN;
    if (!token) return { error: 'no Supervisor here (not Home Assistant): restart the container by hand' };
    setTimeout(() => fetch('http://supervisor/addons/self/restart', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).catch(() => {}), 500);
    return { ok: true, text: 'restarting the add-on, every business on it (about a minute without WhatsApp)' };
  },
});
// The add-on's page (Home Assistant ingress: only the Supervisor's proxy is answered). The switch lives in the brain.
let testOn = false; // the test switch, as last seen: no update check and no POST /host while Paseo is "down"
const noteTest = (st) => { testOn = !!st?.on; return st; };
// On a gateway with several businesses it is switched for all of them, and the page lists them.
const others = async () => (await readBusinesses(DATA)).filter((b) => !b.gone);
const line = (name, h) => ({ name, state: !h ? 'stopped' : h.ok ? 'ok' : 'starting', version: h?.version ?? null, numbersUp: h?.numbersUp ?? null, numbersTotal: h?.numbersTotal ?? null });
if (!SLOT) createIngress({ log, brain: {
  state: async () => noteTest(await launcher.brainLocal('GET', '/box-test/paseo-down')),
  set: async (on) => {
    const st = noteTest(await launcher.brainLocal('POST', '/box-test/paseo-down', { on }));
    for (const b of await others()) await launcher.brainLocal('POST', '/box-test/paseo-down', { on }, portsOf(b.slot).brain).catch((err) => log(`${b.name}: the test switch did not reach it (${err.message})`));
    return st;
  },
}, businesses: async () => [line(ownName, await launcher.brainHealth()), ...await Promise.all((await others()).map(async (b) => line(b.name, await launcher.healthOf(portsOf(b.slot).brain))))],
}).listen(INGRESS_PORT, '0.0.0.0');
// Which other businesses belong on this gateway: Paseo says (Platform → Add another business), nothing is typed here.
let newOnes = false; // one was just added: its keys are ready in seconds, so ask again soon
const askBusinesses = () => (testOn ? Promise.resolve() : syncBusinesses({ data: DATA, log, list: async () => { const r = await call('GET', `/businesses?app=${APP_VERSION}`); newOnes = !!r.businesses?.some((b) => !b.hasKey && !b.retired); return r; },
  register: (id, keys) => call('POST', `/businesses/${id}/keys`, { json: keys }) }).catch((err) => { if (err.status !== 404) log(`other businesses not read: ${err.message}`); }))
  .then(() => { if (newOnes) { newOnes = false; setTimeout(askBusinesses, 5_000).unref(); } });
if (!SLOT) { askBusinesses(); setInterval(askBusinesses, 60_000).unref(); }
// No gateway version on this box yet (a fresh add-on without a factory version): the first one comes from Paseo.
while (!launcher.hasRunnable(await launcher.running())) {
  const o = await launcher.checkForUpdate().catch((err) => `failed: ${err.message}`);
  if (launcher.hasRunnable(await launcher.running())) break;
  log(`waiting for a gateway version from Paseo (${o}); again in 60 s`);
  await new Promise((r) => setTimeout(r, 60_000));
}
if (!launcher.brain) await launcher.startBrain();
log(`started (gateway ${await launcher.running()}, box key ${PUB.slice(8, 20)}…)`);
const check = () => (testOn ? Promise.resolve('same') : launcher.checkForUpdate()).then((o) => { if (o !== 'same') log(`update check: ${o}`); }).catch((err) => log(`update check failed: ${err.message}`));
setTimeout(check, 60_000).unref();
setInterval(() => { check(); syncAccess().catch(() => {}); }, CHECK_MS);
// The host's facts for Platform's alerts (UPS on battery, the disk), every minute — unless the brain's link carries them.
setInterval(async () => {
  // The switch turns itself off in the brain after 2 h (or the brain restarted): read it again, not only from the page.
  // Another business's gateway is switched by slot 0: read every time.
  if (testOn || SLOT) await launcher.brainLocal('GET', '/box-test/paseo-down').then(noteTest).catch(() => { testOn = false; });
  if (testOn) return;
  const h = await launcher.brainHealth();
  if (h?.healthOnLink === true) return;
  call('POST', '/host', { json: await hostReport() }).catch(() => {});
}, 60_000).unref();
launcher.resumeTrial().catch((err) => log(`trial check failed: ${err.message}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  await launcher.stopBrain(); // the gateway closes its numbers
  await call('POST', '/bye', { json: {}, timeoutMs: 3000 }).catch(() => {}); // the next start is not held back
  process.exit(0);
});
