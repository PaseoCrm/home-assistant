#!/usr/bin/env node
/**
 * The support console's words on a WhatsApp gateway add-on (owner 13/12/2026: "connect remotely to the boxes from
 * Platform"). sshd runs this as the ForceCommand for Paseo's control key (user paseo; sshd_config): exactly these words,
 * nothing else — the answers come from the launcher (127.0.0.1:3059), never a shell:
 *   status · log · restart · update · rollback · reboot · nettest · access (read Paseo's access keys now)
 * PASEO_CONSOLE_PORT (run.sh, in this business's own sshd config) names the launcher of THIS business; 3059 by default.
 * "reboot" restarts this add-on through Home Assistant's Supervisor (never the Home Assistant host itself: we never touch
 * HA OS). The log is the brain's RAM ring with phone numbers and keys masked.
 */
import http from 'node:http';

const cmd = String(process.env.SSH_ORIGINAL_COMMAND || process.argv[2] || '').trim();
const WORDS = { status: ['GET', '/status'], log: ['GET', '/log'], restart: ['POST', '/restart'], update: ['POST', '/update'],
  rollback: ['POST', '/rollback'], nettest: ['GET', '/nettest'], access: ['POST', '/access'] };

function local(method, path) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: Number(process.env.PASEO_CONSOLE_PORT) || 3059, method, path, timeout: 600_000 }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(b));
    });
    req.on('error', (e) => resolve(JSON.stringify({ error: `the launcher did not answer: ${e.message}` })));
    req.end();
  });
}

if (cmd === 'reboot') {
  // The launcher restarts this add-on through the Supervisor (it has SUPERVISOR_TOKEN; an sshd session doesn't).
  console.log(await local('POST', '/reboot'));
} else if (WORDS[cmd]) {
  console.log(await local(...WORDS[cmd]));
} else {
  console.log(JSON.stringify({ error: 'refused: unknown command' }));
  process.exit(2);
}
