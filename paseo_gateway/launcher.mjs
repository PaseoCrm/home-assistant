/**
 * The WhatsApp gateway's launcher — the RESCUE CORE (owner 13/12/2026: "we mustn't brick devices"; design §6 "Never
 * brick a box"). It is part of the add-on image itself and is never updated in place: it changes only when the add-on
 * is updated (rarely, by the owner of the Home Assistant). Whatever happens to the gateway version it runs, this keeps:
 *   - phoning home: the update check every 10 minutes (signed with the box key) — a fix can always reach the box;
 *   - the updater: download → check the sha256 AND Paseo's signature (ssh-keygen -Y verify, the key baked into the
 *     image) FULLY before switching → unpack to its own folder → switch with atomic writes (write + fsync + rename) →
 *     try it: healthy within TRIAL_MS or back to the previous version by itself. The previous version is always kept;
 *     the factory version baked into the image is the last fall back. Never a downgrade except Paseo's own roll back;
 *   - the brain (the WhatsApp gateway: whatsapp-service in box mode) started and restarted (backoff 5 s → 60 s);
 *   - the support console's local answers (127.0.0.1:3059, for the control command sshd runs: console.mjs);
 *   - the brain's local doors (owner 16/12/2026, no-lease design): it starts the brain with BOX_LOCAL_TOKEN (random per
 *     start: only this launcher may flip the brain's test switch, brainLocal) and BOX_HOST_FACTS_URL (the host facts —
 *     UPS, disk — the brain sends with its link's heartbeat: console.mjs's port, /host).
 * Nothing WhatsApp-related is written to disk: the login stays in the brain's RAM. The brain's log is kept in RAM (a
 * ring of RING lines, phone-number-like digits masked) for the console; only short lines reach the add-on's log.
 *
 *   createLauncher({ data, factoryDir, signers, arch, api, spawnBrain, fetchHealth, now, log, localToken,
 *                    brainPort, consolePort, sshPort, callsDir, takeTurn }) → launcher
 *     the last five: this business's own on a gateway with several (businesses.mjs); an update waits ('busy') while
 *     another business on it updates
 *     .brainLocal(method, path, json) → the brain's answer on 127.0.0.1:3050 with the local token (the test switch)
 *     .brainHealth() → the brain's /box-health | null
 *   writeAtomic(file, text)   readState(data)   VERSION, compareVersions                                   (exported for tests)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';

export const TRIAL_MS = 5 * 60e3;
export const CHECK_MS = 10 * 60e3;
export const RING = 2000;
export const VERSION = /^\d{4}\.\d{1,2}\.\d{1,2}(-\d{1,4})?$/;

export function compareVersions(a, b) {
    const pa = String(a).split(/[.-]/).map(Number); const pb = String(b).split(/[.-]/).map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) { const x = pa[i] || 0; const y = pb[i] || 0; if (x !== y) return x < y ? -1 : 1; }
    return 0;
}

/** write + fsync + rename + fsync of the folder: after a power cut, the old file or the new one — never half of one. */
export async function writeAtomic(file, text) {
    const tmp = `${file}.${process.pid}.tmp`;
    const fh = await fsp.open(tmp, 'w', 0o600);
    try { await fh.writeFile(text); await fh.sync(); } finally { await fh.close(); }
    await fsp.rename(tmp, file);
    const dir = await fsp.open(path.dirname(file), 'r');
    try { await dir.sync(); } catch { /* some filesystems can't sync a folder */ } finally { await dir.close(); }
}

const stateFile = (data) => path.join(data, 'gateway', 'state.json');
export async function readState(data) {
    try { return JSON.parse(await fsp.readFile(stateFile(data), 'utf8')); } catch { return { current: null, previous: null, trying: null, failed: null }; }
}
const saveState = async (data, s) => {
    // Reports waiting for Paseo survive every other change of the state.
    const pending = s.pending ?? (await readState(data)).pending;
    return writeAtomic(stateFile(data), JSON.stringify({ ...s, ...(pending?.length ? { pending } : {}) }));
};

const sha256File = (file) => new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});

const run = (file, args, { input = null, cwd } = {}) => new Promise((resolve, reject) => {
    const c = execFile(file, args, { timeout: 120_000, cwd, maxBuffer: 4 << 20 }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr: String(stderr) })) : resolve(String(stdout))));
    if (input !== null) c.stdin.end(input); else c.stdin.end();
});

/** Paseo's signature on the release manifest (the release key is baked into this image: `signers`). */
export async function verifySignature({ manifest, signature, signers, tmpDir }) {
    const sig = path.join(tmpDir, `sig-${process.pid}-${Date.now()}`);
    await fsp.writeFile(sig, signature, { mode: 0o600 });
    try { await run('ssh-keygen', ['-Y', 'verify', '-f', signers, '-I', 'paseo-release', '-n', 'paseo-gateway', '-s', sig], { input: manifest }); return true; }
    catch { return false; }
    finally { await fsp.rm(sig, { force: true }); }
}

/** Phone numbers and long secrets never stay in the console's log. */
export const maskLine = (l) => String(l).replace(/\+?\d[\d ]{6,}\d/g, (m) => `${'•'.repeat(Math.max(0, m.length - 4))}${m.slice(-4)}`)
    .replace(/[A-Za-z0-9+/=]{40,}/g, '[…]').slice(0, 400);

export function createLauncher({ data = '/data', factoryDir = '/opt/paseo-gateway/factory', signers = '/opt/paseo-gateway/allowed_signers', arch = process.arch === 'arm64' ? 'arm64' : 'amd64',
    api, spawnBrain = null, fetchHealth = null, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = (l) => console.log(`[paseo-gateway] ${l}`),
    localToken = crypto.randomBytes(32).toString('hex'), brainPort = 3050, consolePort = 3059, sshPort = 2222, callsDir = null, takeTurn = () => () => {} } = {}) {
    const versionsDir = path.join(data, 'gateway', 'versions');
    const dlDir = path.join(data, 'gateway', 'download');
    const ring = [];
    let brain = null; let brainWanted = true; let restarts = 0;
    let updating = Promise.resolve();
    let factoryVersion = null;
    try { factoryVersion = fs.readFileSync(path.join(factoryDir, 'VERSION'), 'utf8').trim(); } catch { factoryVersion = 'factory'; }

    const dirOf = (v) => (!v || v === factoryVersion ? factoryDir : path.join(versionsDir, v));
    const remember = (line) => { ring.push(`${new Date(now()).toISOString()} ${maskLine(line)}`); if (ring.length > RING) ring.splice(0, ring.length - RING); };

    const l = {
        ring, get brain() { return brain; }, localToken,
        async init() {
            await fsp.mkdir(versionsDir, { recursive: true, mode: 0o700 });
            await fsp.rm(dlDir, { recursive: true, force: true }); // a download cut by a power cut: thrown away, never used
            await fsp.mkdir(dlDir, { recursive: true, mode: 0o700 });
            for (const n of await fsp.readdir(versionsDir)) if (n.endsWith('.tmp')) await fsp.rm(path.join(versionsDir, n), { recursive: true, force: true });
            const s = await readState(data);
            // A trial that was running when the power went: the try-once rule — the next start runs the previous one.
            if (s.trying && now() - s.trying.since > TRIAL_MS) return l.rollback(s, 'the trial did not finish (restart during the trial)');
            if (s.current && !fs.existsSync(path.join(dirOf(s.current), 'index.js'))) {
                log(`version ${s.current} is missing on disk: back to ${s.previous || 'the factory version'}`);
                await saveState(data, { ...s, current: s.previous || null, trying: null });
            }
            return readState(data);
        },
        /** After a restart during a trial (under TRIAL_MS ago): the health loop goes on for the time that is left. */
        resumeTrial() {
            const p = updating.then(async () => {
                const s = await readState(data);
                if (!s.trying) return null;
                return l.watchTrial(s.trying.version, s.previous, s, s.trying.since);
            });
            updating = p.catch(() => {});
            return p;
        },
        /**
         * Tell Paseo what happened (kept / rolled back / refused). Not reachable yet — e.g. a roll back at start, before this
         * start said /hello — it waits in the state file and goes with flushReports() (review 13/12: else Paseo never
         * learns the bad version and offers it again).
         */
        async report(r) {
            try { await api.report(r); } catch {
                const s = await readState(data);
                await saveState(data, { ...s, pending: [...(s.pending || []), r].slice(-5) });
            }
        },
        async flushReports() {
            const s = await readState(data);
            if (!s.pending?.length) return 0;
            for (const r of s.pending) await api.report(r);
            await saveState(data, { ...(await readState(data)), pending: [] });
            return s.pending.length;
        },
        async running() { const s = await readState(data); return s.current || factoryVersion; },
        hasRunnable: (v) => fs.existsSync(path.join(dirOf(v), 'index.js')),

        startBrain: async () => {
            const v = await l.running();
            brainWanted = true;
            brain = (spawnBrain || defaultSpawn)(dirOf(v), v, remember);
            brain.on?.('exit', (code) => {
                remember(`brain exited (${code})`);
                brain = null;
                if (!brainWanted) return;
                restarts += 1;
                const wait = Math.min(60_000, 5_000 * restarts);
                log(`gateway stopped (exit ${code}): starting again in ${wait / 1000} s`);
                setTimeout(() => { if (brainWanted && !brain) l.startBrain(); }, wait).unref?.();
            });
            return v;
        },
        async stopBrain() {
            brainWanted = false;
            const b = brain;
            if (!b) return;
            await new Promise((resolve) => { b.once?.('exit', resolve); b.kill?.('SIGTERM'); setTimeout(() => { b.kill?.('SIGKILL'); resolve(); }, 15_000).unref?.(); });
            brain = null;
        },
        async restartBrain() { await l.stopBrain(); restarts = 0; return l.startBrain(); },

        /** Ask Paseo which version to run; install it (checked) and try it. → outcome. One at a time (a console
         *  "update" while the 10-minute check runs waits for it). */
        checkForUpdate() {
            const p = updating.then(() => l.checkOnce(), () => l.checkOnce());
            updating = p.catch(() => {});
            return p;
        },
        async checkOnce() {
            const done = takeTurn();
            if (!done) return 'busy';
            try { return await l.checkNow(); } finally { done(); }
        },
        async checkNow() {
            const s = await readState(data);
            const current = s.current || factoryVersion;
            const r = await api.release(arch);
            if (!r?.version || r.version === current) return 'same';
            if (!VERSION.test(r.version)) return 'refused';
            // Never older than the highest version this box has kept (nor the factory one), except the previous one (Paseo's
            // roll back): an old signed release replayed can't take a box back to a known-bad version.
            const back = r.version === s.previous;
            const floor = [s.floor, current, factoryVersion].filter((v) => v && VERSION.test(v)).sort(compareVersions).pop();
            if (!back && floor && compareVersions(r.version, floor) < 0) { log(`refused ${r.version}: older than ${floor}`); return 'refused'; }
            if (!fs.existsSync(path.join(dirOf(r.version), 'index.js'))) {
                const ok = await l.install(r);
                if (!ok) { await l.report({ current, previous: s.previous, outcome: 'refused', failed: r.version }); return 'refused'; }
            }
            return l.switchTo(r.version, { back });
        },

        /** Download, check the signature and the sha256 FULLY, unpack to its own folder: only then is it a version. */
        async install(r) {
            let manifest;
            try { manifest = JSON.parse(r.manifest); } catch { return false; }
            if (manifest.version !== r.version || manifest.files?.[arch]?.sha256 !== r.sha256) { log(`refused ${r.version}: the manifest does not match`); return false; }
            // The signed release carries its own end date (build.sh: 1 year): an old signature can't be replayed for ever.
            if (manifest.expires && !(Date.parse(manifest.expires) > Date.now())) { log(`refused ${r.version}: its release expired ${manifest.expires}`); return false; }
            if (!(await verifySignature({ manifest: r.manifest, signature: r.signature, signers, tmpDir: dlDir }))) { log(`refused ${r.version}: not signed by Paseo`); return false; }
            const file = path.join(dlDir, `${r.version}-${arch}.tar.gz`);
            await api.download(r.version, arch, `${file}.part`);
            if ((await sha256File(`${file}.part`)) !== r.sha256) { await fsp.rm(`${file}.part`, { force: true }); log(`refused ${r.version}: the download is not the signed file`); return false; }
            await fsp.rename(`${file}.part`, file);
            const tmp = path.join(versionsDir, `${r.version}.tmp`);
            await fsp.rm(tmp, { recursive: true, force: true });
            await fsp.mkdir(tmp, { recursive: true, mode: 0o700 });
            await run('tar', ['-xzf', file, '-C', tmp, '--no-same-owner']);
            await fsp.rm(file, { force: true });
            if (!fs.existsSync(path.join(tmp, 'index.js'))) { await fsp.rm(tmp, { recursive: true, force: true }); log(`refused ${r.version}: not a gateway`); return false; }
            await fsp.rename(tmp, path.join(versionsDir, r.version));
            log(`version ${r.version} checked and unpacked`);
            return true;
        },

        /** Switch (state written atomically first), run it, keep it only if healthy within TRIAL_MS. */
        async switchTo(version, { back = false } = {}) {
            const s = await readState(data);
            const from = s.current || factoryVersion;
            await saveState(data, { current: version, previous: from, trying: { version, since: now() }, failed: s.failed || null, floor: s.floor || null });
            log(`switching ${from} → ${version}${back ? ' (roll back asked by Paseo)' : ''}`);
            await l.restartBrain();
            return l.watchTrial(version, from, s, now());
        },

        /** The trial's health loop: kept once healthy, rolled back when TRIAL_MS since `since` passed without it. */
        async watchTrial(version, from, s, since) {
            while (now() - since < TRIAL_MS) {
                await sleep(10_000);
                const h = await (fetchHealth || defaultHealth)().catch(() => null);
                if (h?.ok) {
                    const floor = [s.floor, version].filter(Boolean).sort(compareVersions).pop();
                    await saveState(data, { current: version, previous: from, trying: null, failed: s.failed || null, floor });
                    await l.prune();
                    log(`version ${version} kept`);
                    await l.report({ current: version, previous: from, outcome: 'kept' });
                    return 'kept';
                }
            }
            return l.rollback(await readState(data), `${version} was not healthy within ${TRIAL_MS / 60e3} minutes`);
        },

        async rollback(s, why) {
            const to = s.previous && s.previous !== s.current ? s.previous : factoryVersion;
            log(`rolling back to ${to}: ${why}`);
            await saveState(data, { current: to === factoryVersion ? null : to, previous: s.current, trying: null, failed: s.current, floor: s.floor || null });
            if (brain || brainWanted) await l.restartBrain().catch(() => {});
            await l.report({ current: to, previous: s.current, outcome: 'rolled-back', failed: s.current });
            return 'rolled-back';
        },

        /** Keep the current and the previous version (and the factory one in the image); the rest go. */
        async prune() {
            const s = await readState(data);
            for (const n of await fsp.readdir(versionsDir)) {
                if (n === s.current || n === s.previous) continue;
                await fsp.rm(path.join(versionsDir, n), { recursive: true, force: true });
            }
        },

        /** The support console's local answers (127.0.0.1 only; console.mjs is what sshd runs for Paseo). */
        serveConsole(port = consolePort, extra = {}) {
            const srv = http.createServer(async (req, res) => {
                const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
                try {
                    if (req.url === '/status') return send(200, { ...(await readState(data)), factory: factoryVersion, brainRunning: !!brain, restarts, health: await (fetchHealth || defaultHealth)().catch(() => null), ...(extra.status ? await extra.status() : {}) });
                    if (req.url === '/log') return send(200, { lines: ring.slice(-300) });
                    if (req.method === 'POST' && req.url === '/restart') { await l.restartBrain(); return send(200, { ok: true }); }
                    if (req.method === 'POST' && req.url === '/update') { return send(200, { outcome: await l.checkForUpdate() }); }
                    if (req.method === 'POST' && req.url === '/rollback') { return send(200, { outcome: await l.rollback(await readState(data), 'asked from Platform') }); }
                    if (extra[req.url] && (req.method === 'POST' || !['/reboot', '/access'].includes(req.url))) return send(200, await extra[req.url](req));
                    send(404, { error: 'unknown' });
                } catch (err) { send(500, { error: err.message }); }
            });
            srv.listen(port, '127.0.0.1');
            return srv;
        },
    };

    function defaultSpawn(dir, version, onLine) {
        const child = spawn(process.execPath, [path.join(dir, 'index.js')], {
            cwd: '/tmp', stdio: ['ignore', 'pipe', 'pipe'],
            env: { PATH: process.env.PATH, NODE_ENV: 'production', WA_STORE: 'remote', BOX_API_URL: process.env.BOX_API_URL, ...(process.env.BOX_API_INSECURE_LOCAL === '1' ? { BOX_API_INSECURE_LOCAL: '1' } : {}), BOX_KEY_FILE: path.join(data, 'box_key.pem'),
                BOX_BOOT_ID: process.env.BOX_BOOT_ID, GATEWAY_VERSION: version, PORT: String(brainPort), HOST: '127.0.0.1', LOG_LEVEL: process.env.GATEWAY_LOG_LEVEL || 'warn',
                BOX_LOCAL_TOKEN: localToken, BOX_HOST_FACTS_URL: `http://127.0.0.1:${consolePort}/host`,
                GATEWAY_SSH_PORT: String(sshPort), ...(callsDir ? { GATEWAY_CALLS_DIR: callsDir } : {}) },
        });
        for (const s of [child.stdout, child.stderr]) {
            let buf = '';
            s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } });
        }
        return child;
    }
    /** One call to the brain's local door (its test switch) with this launcher's token. → its JSON answer, or throws. */
    /** The brain's /box-health (null when it doesn't answer). */
    l.brainHealth = () => (fetchHealth || defaultHealth)().catch(() => null);
    /** The same of another business's gateway on this device, by its port (the add-on's page). */
    l.healthOf = (port) => defaultHealth(port).catch(() => null);
    l.brainLocal = (method, p, json, port = brainPort) => new Promise((resolve, reject) => {
        const body = json === undefined ? null : Buffer.from(JSON.stringify(json));
        const req = http.request({ host: '127.0.0.1', port, method, path: p, timeout: 10_000,
            headers: { 'X-Box-Local': localToken, ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}) } }, (res) => {
            let b = ''; res.on('data', (d) => { b += d; });
            res.on('end', () => {
                let j = null; try { j = JSON.parse(b); } catch { /* not JSON */ }
                if (res.statusCode === 404) return reject(new Error('this gateway version has no test switch yet'));
                if (res.statusCode >= 400 || !j) return reject(new Error(j?.error || `HTTP ${res.statusCode}`));
                resolve(j);
            });
        });
        req.on('error', (err) => reject(new Error(`the gateway is not running (${err.message})`)));
        req.on('timeout', () => req.destroy(new Error('no answer in 10 s')));
        req.end(body || undefined);
    });
    async function defaultHealth(port = brainPort) {
        return new Promise((resolve) => {
            const req = http.get(`http://127.0.0.1:${port}/box-health`, { timeout: 5000 }, (res) => {
                let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
            });
            req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); });
        });
    }
    return l;
}
