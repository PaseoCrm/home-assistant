/**
 * The businesses this gateway device runs (owner 29/12/2026: one app, several businesses, all of it done in Paseo).
 * The device's own business is slot 0, in /data as always. Each other one has a slot (1–7), its folder
 * /data/businesses/<id> (its own keys, tunnel files and gateway versions) and its own processes and ports, and is its
 * own gateway in Paseo: Paseo's walls between businesses do not change.
 *
 *   /data/businesses.json   { list: [{ id, name, business, slot, gone? }] }   written by the device's own launcher (main.mjs,
 *                           from Paseo's GET /businesses), read by supervisor.mjs, which starts and stops the processes. It
 *                           is kept here so that every business starts again after a power cut while Paseo can't be reached.
 *
 *   MAX_ON_ONE · portsOf(slot) → { brain, console, ssh }
 *   dirOf(data, id) · readBusinesses(data) → [entry]        (anything odd in the file is left out)
 *   merge(known, listed) → [entry]      Paseo's list into ours: a new one gets the lowest free slot; `retired` → gone (it is
 *                           stopped and its folder removed); one that is only MISSING from an answer keeps running (pure)
 *   syncBusinesses({ data, list, register, log }) → [entry]     one round: ask, write, register the keys a new one has made
 *   takeTurn({ dir, pid, alive }) → done() | null      one business updates its gateway version at a time on this device
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { writeAtomic } from './launcher.mjs';
import { publicOf } from './box-sign.js';

export const APP_VERSION = '1.2.0'; // the same as config.yaml's version (test/businesses.test.mjs)
export const MAX_ON_ONE = 8;
/** Slot 0 keeps today's ports; everything listens on 127.0.0.1 inside the container. */
export const portsOf = (slot) => (slot ? { brain: 3050 + slot, console: 3100 + slot, ssh: 2222 + slot } : { brain: 3050, console: 3059, ssh: 2222 });
export const dirOf = (data, id) => path.join(data, 'businesses', String(Number(id)));
const fileOf = (data) => path.join(data, 'businesses.json');

const okId = (v) => Number.isSafeInteger(v) && v > 0;
const okSlot = (v) => Number.isInteger(v) && v >= 1 && v < MAX_ON_ONE;
const word = (v, max) => String(v ?? '').replace(/[^\p{L}\p{N} .&'()-]/gu, '').slice(0, max);
const NAME = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

export async function readBusinesses(data) {
  let list; try { list = JSON.parse(await fsp.readFile(fileOf(data), 'utf8')).list; } catch { return []; }
  const ids = new Set(); const slots = new Set(); const out = [];
  for (const b of Array.isArray(list) ? list : []) {
    if (!okId(b?.id) || !okSlot(b.slot) || !NAME.test(b.name) || ids.has(b.id) || slots.has(b.slot)) continue;
    ids.add(b.id); slots.add(b.slot);
    out.push({ id: b.id, name: b.name, business: word(b.business, 60), slot: b.slot, ...(b.gone === true ? { gone: true } : {}) });
  }
  return out;
}

export function merge(known, listed) {
  const said = new Map((Array.isArray(listed) ? listed : []).filter((b) => okId(b?.id) && NAME.test(b.name)).map((b) => [b.id, b]));
  const out = known.map((b) => {
    const s = said.get(b.id);
    if (!s) return b;
    return { id: b.id, name: s.name, business: word(s.business, 60), slot: b.slot, ...(s.retired === true || b.gone ? { gone: true } : {}) };
  });
  for (const s of said.values()) {
    if (s.retired || out.some((b) => b.id === s.id)) continue;
    const slot = Array.from({ length: MAX_ON_ONE - 1 }, (_, i) => i + 1).find((n) => !out.some((b) => b.slot === n));
    if (!slot) break; // full: Paseo doesn't add more either
    out.push({ id: s.id, name: s.name, business: word(s.business, 60), slot });
  }
  return out;
}

const publicKeysOf = async (dir) => ({
  boxKey: publicOf(await fsp.readFile(path.join(dir, 'box_key.pem'), 'utf8')),
  tunnelKey: (await fsp.readFile(path.join(dir, 'ssh', 'id_ed25519.pub'), 'utf8')).trim(),
  hostKey: (await fsp.readFile(path.join(dir, 'ssh', 'ssh_host_ed25519_key.pub'), 'utf8')).trim(),
});

export async function syncBusinesses({ data, list, register, log = () => {} }) {
  const answer = await list();
  if (!Array.isArray(answer?.businesses)) return readBusinesses(data);
  const known = await readBusinesses(data);
  // A retired one goes from our list once the supervisor has stopped it and removed its folder.
  const next = merge(known, answer.businesses).filter((b) => !(b.gone && !fs.existsSync(dirOf(data, b.id))));
  if (JSON.stringify(next) !== JSON.stringify(known)) {
    await writeAtomic(fileOf(data), JSON.stringify({ list: next }));
    for (const b of next) if (!known.some((k) => k.id === b.id)) log(`another business on this gateway: ${b.name}`);
  }
  for (const b of next) {
    if (b.gone || answer.businesses.find((x) => x.id === b.id)?.hasKey !== false) continue;
    let keys; try { keys = await publicKeysOf(dirOf(data, b.id)); } catch { continue; } // still being made
    try { await register(b.id, keys); log(`${b.name}: its keys are registered in Paseo`); } catch (err) { log(`${b.name}: its keys are not registered yet (${err.message})`); }
  }
  return next;
}

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; } };
export function takeTurn({ dir = process.env.PASEO_TURN_DIR || null, pid = process.pid, alive = isAlive } = {}) {
  if (!dir) return () => {};
  const file = path.join(dir, 'updating');
  for (let i = 0; i < 2; i += 1) {
    try {
      fs.writeFileSync(file, String(pid), { flag: 'wx', mode: 0o600 });
      return () => { try { if (fs.readFileSync(file, 'utf8') === String(pid)) fs.unlinkSync(file); } catch { /* gone */ } };
    } catch (err) {
      if (err.code !== 'EEXIST') return () => {}; // no such folder: never stop an update for that
      let other = 0; try { other = Number(fs.readFileSync(file, 'utf8')); } catch { continue; }
      if (other && other !== pid && alive(other)) return null;
      try { fs.unlinkSync(file); } catch { /* gone */ }
    }
  }
  return null;
}
