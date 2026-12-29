/**
 * The add-on's first process (1.2.0, owner 29/12/2026): it starts one gateway per business and keeps each going. With one
 * business that is run.sh in /data with today's ports: nothing else changes. Each business is its own group of processes
 * (run.sh → its sshd, its tunnel, its launcher main.mjs → its WhatsApp gateway): one that stops is started again alone
 * (5 s, then longer, at most 60 s) and never touches the others.
 *
 *   createSupervisor({ data, env, start, killGroup, now, log }) → { tick(), stop(), running() }
 *     tick()   every 3 s: start what businesses.json lists and is not running; stop what is gone from it; a retired one's
 *              folder (its keys, which Paseo refuses for ever) is removed after it stopped
 *     stop()   the container stops: every launcher is asked to close its numbers, then everything ends
 *   envOf({ env, data, entry, options, token }) → the environment of one business's processes          (pure)
 * Never knows a message, a number or a login. Home Assistant's own token only goes to the device's own business.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirOf, portsOf, readBusinesses } from './businesses.mjs';

export const TICK_MS = 3_000;
const STEADY_MS = 10 * 60e3;
const STOP_MS = 18_000;
// Settings of the device's own business only: Paseo gives every other one its own.
const OWN_ONLY = ['SUPERVISOR_TOKEN', 'HASSIO_TOKEN', 'PASEO_SERVER', 'PASEO_SERVER_PORT', 'PASEO_SERVER_HOST_KEY', 'PASEO_TUNNEL_PORT', 'BOX_BOOT_ID'];

export function envOf({ env, data, entry, options = {}, token, shared }) {
  const p = portsOf(entry.slot);
  const out = { ...env, PASEO_SLOT: String(entry.slot), PASEO_BRAIN_PORT: String(p.brain), PASEO_CONSOLE_PORT: String(p.console), PASEO_SSH_PORT: String(p.ssh),
    PASEO_LOCAL_TOKEN: token, ...(shared ? { GATEWAY_CALLS_DIR: path.join(shared, 'calls'), PASEO_TURN_DIR: shared } : {}) };
  if (!entry.slot) return { ...out, PASEO_DATA_DIR: data };
  for (const k of OWN_ONLY) delete out[k];
  if (options.paseo) out.PASEO_URL = String(options.paseo);
  if (options.nut) out.PASEO_NUT = String(options.nut);
  return { ...out, PASEO_DATA_DIR: dirOf(data, entry.id), PASEO_ACCESS_DIR: `/etc/paseo-access-${entry.slot}`, PASEO_NAME: entry.name };
}

const startRun = (env) => spawn(fileURLToPath(new URL('./run.sh', import.meta.url)), [], { env, stdio: 'inherit', detached: true });
const killAll = (pid, sig) => { try { process.kill(-pid, sig); } catch { /* nothing left of it */ } };

export function createSupervisor({ data = '/data', env = process.env, start = startRun, killGroup = killAll, now = () => Date.now(), shared = null,
  log = (l) => console.log(`[paseo-gateway] ${l}`) } = {}) {
  const token = crypto.randomBytes(32).toString('hex'); // the launchers' own door to their gateways (the test switch), new each start
  const up = new Map(); // id (0 = the device's own) → { entry, child, since, tries, nextAt, stopping }
  let stopping = false; let ticking = null;

  const options = () => { try { return JSON.parse(fs.readFileSync(path.join(data, 'options.json'), 'utf8')); } catch { return {}; } };
  function launch(entry, u) {
    if (entry.slot) fs.mkdirSync(dirOf(data, entry.id), { recursive: true, mode: 0o700 });
    const child = start(envOf({ env, data, entry, options: options(), token, shared }));
    Object.assign(u, { entry, child, since: now() });
    let ended = false;
    const end = (why) => {
      if (ended) return; ended = true;
      // Nothing of it may stay behind: two gateways with one login would fight over it.
      if (child.pid) killGroup(child.pid, 'SIGKILL');
      u.child = null;
      if (stopping || u.stopping) return;
      u.tries = now() - u.since > STEADY_MS ? 1 : u.tries + 1;
      const wait = Math.min(60_000, 5_000 * u.tries);
      u.nextAt = now() + wait;
      log(`${entry.slot ? entry.name : 'the gateway'} stopped (${why}): starting again in ${wait / 1000} s`);
    };
    child.once('exit', (code, sig) => end(sig || `exit ${code}`));
    child.once('error', (err) => end(err.message));
  }
  async function halt(u) {
    u.stopping = true;
    const c = u.child;
    if (!c) return;
    await new Promise((resolve) => {
      const t = setTimeout(() => { if (c.pid) killGroup(c.pid, 'SIGKILL'); resolve(); }, STOP_MS);
      c.once('exit', () => { clearTimeout(t); resolve(); });
      c.kill('SIGTERM'); // its launcher closes the numbers and says bye to Paseo
    });
  }
  async function round() {
    const list = await readBusinesses(data);
    const wanted = [{ id: 0, slot: 0, name: 'own' }, ...list.filter((b) => !b.gone)];
    for (const [id, u] of up) {
      const w = wanted.find((b) => b.id === id);
      if (w && w.slot === u.entry.slot) continue;
      log(`${u.entry.name}: not on this gateway any more, stopping it`);
      await halt(u); up.delete(id);
    }
    for (const b of list) if (b.gone) await fsp.rm(dirOf(data, b.id), { recursive: true, force: true });
    for (const b of wanted) {
      if (stopping) return;
      const u = up.get(b.id) || { tries: 0, nextAt: 0 };
      up.set(b.id, u);
      if (u.child || now() < u.nextAt) continue;
      try { launch(b, u); } catch (err) { u.entry = b; u.child = null; u.tries += 1; u.nextAt = now() + Math.min(60_000, 5_000 * u.tries); log(`${b.name} could not start: ${err.message}`); }
    }
  }
  return {
    tick() { if (stopping) return Promise.resolve(); ticking ||= round().catch((err) => log(`businesses not read: ${err.message}`)).finally(() => { ticking = null; }); return ticking; },
    async stop() { stopping = true; await ticking; await Promise.all([...up.values()].map(halt)); },
    running: () => [...up.values()].filter((u) => u.child).map((u) => u.entry.id),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // RAM, empty at each start: who is updating, how many calls are on (call-slots.js in the gateway).
  let shared = '/dev/shm/paseo-gateway';
  try { fs.rmSync(shared, { recursive: true, force: true }); fs.mkdirSync(`${shared}/calls`, { recursive: true, mode: 0o700 }); } catch { shared = null; }
  const s = createSupervisor({ data: process.env.PASEO_DATA_DIR || '/data', shared });
  await s.tick();
  setInterval(() => s.tick(), TICK_MS);
  let ending = false;
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { if (ending) return; ending = true; await s.stop(); process.exit(0); });
}
