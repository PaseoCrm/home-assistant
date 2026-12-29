#!/bin/sh
# Paseo WhatsApp gateway add-on: start (design §8). Options from /data/options.json (Home Assistant) or the environment
# (plain Docker / the Paseo box: PASEO_URL, PASEO_NUT; overrides: PASEO_SERVER, PASEO_SERVER_PORT, PASEO_SERVER_HOST_KEY, PASEO_TUNNEL_PORT).
#   1. The box's keys, made once in /data (never leave it; out of HA backups): the Box API key (box_key.pem — every
#      request to Paseo is signed with it), the tunnel key, its own sshd's host key. Their public halves are printed:
#      PASEO BOX KEY and PUBLIC KEY → Platform → WhatsApp Connectors (paste once).
#   2. Its own sshd on 127.0.0.1:2222 (the support console + Platform's break-glass shell; sshd_config).
#   3. THE tunnel, once Paseo assigned the box (or the overrides are set): dialled out, pinned host keys, every address of
#      the one DNS name tried in turn, kept up (back-off 5 s → 5 min), on Paseo's 127.0.0.1: its port (+0 reserved for
#      the door) · +1000 → this sshd · +2000 → the gateway's own API (127.0.0.1:3050).
#   4. The launcher (main.mjs): the rescue core — updates, the brain, the console's answers.
# supervisor.mjs runs this once per business on this gateway (1.2.0): the device's own in /data with the ports above; any
# other one with its own PASEO_DATA_DIR, PASEO_ACCESS_DIR and ports (PASEO_SLOT 1–7, businesses.mjs portsOf).
set -eu
DATA="${PASEO_DATA_DIR:-/data}"
OPTS="$DATA/options.json"
SLOT="${PASEO_SLOT:-0}"; BRAIN_PORT="${PASEO_BRAIN_PORT:-3050}"; CONSOLE_PORT="${PASEO_CONSOLE_PORT:-3059}"; LOCAL_SSH_PORT="${PASEO_SSH_PORT:-2222}"
ACCESS="${PASEO_ACCESS_DIR:-/etc/paseo-access}"
log() { echo "[paseo-gateway${PASEO_NAME:+ $PASEO_NAME}] $(date '+%Y-%m-%d %H:%M:%S') $*"; }
die() { log "ERROR: $*"; exit 1; }
opt() { v=""; [ -f "$OPTS" ] && v="$(jq -r --arg k "$1" '.[$k] // empty' "$OPTS")"; [ -z "$v" ] && eval "v=\${$2:-}"; [ -z "$v" ] && v="$3"
        case "$v" in *'
'*) die "option $1 has more than one line" ;; esac; printf '%s' "$v"; }

PASEO="$(opt paseo PASEO_URL https://gateway.paseocrm.com)"
# Local tests only (PASEO_INSECURE_LOCAL=1): a Paseo on this Mac (http://host.docker.internal:<port>), never a real one.
if [ "${PASEO_INSECURE_LOCAL:-}" = 1 ] && printf '%s' "$PASEO" | grep -Eq '^http://host\.docker\.internal:[0-9]{2,5}$'; then export BOX_API_INSECURE_LOCAL=1
else printf '%s' "$PASEO" | grep -Eq '^https://[A-Za-z0-9.-]{1,253}$' || die "paseo must be https://<Paseo's address>"; fi
# Optional overrides (else Paseo hands them over after Platform assigns the box: /data/ssh/tunnel.env, written by main.mjs).
O_SERVER="$(opt server PASEO_SERVER '')"; O_PORT="$(opt server_port PASEO_SERVER_PORT '')"
O_HOSTKEYS="$(opt server_host_key PASEO_SERVER_HOST_KEY '')"; O_TPORT="$(opt tunnel_port PASEO_TUNNEL_PORT '')"
export PASEO_NUT="$(opt nut PASEO_NUT '')"

umask 077
mkdir -p "$DATA/ssh" "$DATA/gateway"
chmod 700 "$DATA" "$DATA/ssh"
[ -f "$DATA/box_key.pem" ] || { log "First start: making this box's keys"; node -e "const k=require('crypto').generateKeyPairSync('ed25519');require('fs').writeFileSync('$DATA/box_key.pem',k.privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600})"; }
[ -f "$DATA/ssh/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -C "paseo-gateway@$(hostname)" -f "$DATA/ssh/id_ed25519"
[ -f "$DATA/ssh/ssh_host_ed25519_key" ] || ssh-keygen -q -t ed25519 -N '' -f "$DATA/ssh/ssh_host_ed25519_key"
mkdir -p "$ACCESS" && chmod 755 "$ACCESS"
for f in control_keys shell_ca.pub shell_principals; do : > "$ACCESS/$f"; chmod 644 "$ACCESS/$f"; done
log "PASEO BOX KEY: $(node --input-type=module -e "import {publicOf} from '/opt/paseo-gateway/box-sign.js'; import fs from 'node:fs'; console.log(publicOf(fs.readFileSync('$DATA/box_key.pem','utf8')))")"
log "PUBLIC KEY: $(cat "$DATA/ssh/id_ed25519.pub")"
log "HOST KEY: $(cut -d' ' -f1,2 "$DATA/ssh/ssh_host_ed25519_key.pub")"

if [ -n "$O_SERVER" ] && [ -n "$O_TPORT" ] && [ -n "$O_HOSTKEYS" ]; then
  printf 'TUNNEL_HOST=%s\nTUNNEL_SSH_PORT=%s\nTUNNEL_PORT=%s\n' "$O_SERVER" "${O_PORT:-22}" "$O_TPORT" > "$DATA/ssh/tunnel.env"
  printf '%s\n' "$O_HOSTKEYS" | tr ',' '\n' | sed 's/^ */paseo-tunnel /' > "$DATA/ssh/known_hosts"
fi

# This business's own sshd: sshd_config with its port, host key, access files and console. In this group of processes
# (-D &), so it ends with the business it belongs to.
SSHD_CONF="/run/paseo-sshd-$SLOT.conf"
sed -e "s#^Port 2222\$#Port $LOCAL_SSH_PORT#" -e "s#/data/ssh/#$DATA/ssh/#" -e "s#/etc/paseo-access/#$ACCESS/#" \
  -e "s#ForceCommand /usr/local/bin/node#ForceCommand PASEO_CONSOLE_PORT=$CONSOLE_PORT /usr/local/bin/node#" /opt/paseo-gateway/sshd_config > "$SSHD_CONF"
/usr/sbin/sshd -D -f "$SSHD_CONF" -E /dev/null &

# The tunnel's settings (Paseo's, or the overrides): its one DNS name, the server's ssh port, this box's port.
tunnel_env() {
  TUNNEL_HOST=""; TUNNEL_SSH_PORT=22; TUNNEL_PORT=""
  # shellcheck disable=SC1091
  [ -f "$DATA/ssh/tunnel.env" ] && . "$DATA/ssh/tunnel.env"
  printf '%s' "$TUNNEL_HOST" | grep -Eq '^[A-Za-z0-9.-]{1,253}$' && printf '%s' "$TUNNEL_PORT" | grep -Eq '^18[0-9]{3}$' \
    && printf '%s' "$TUNNEL_SSH_PORT" | grep -Eq '^[0-9]{1,5}$' && [ -s "$DATA/ssh/known_hosts" ]
}
# The addresses to try: every one DNS gives for the name; if DNS fails, the last ones that worked.
addresses() {
  a="$(getent ahostsv4 "$TUNNEL_HOST" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')"
  if [ -n "$a" ]; then printf '%s' "$a" > "$DATA/ssh/servers.cache"; printf '%s' "$a"; else cat "$DATA/ssh/servers.cache" 2>/dev/null; fi
}

tunnel() {
  delay=5
  while true; do
    if ! tunnel_env; then sleep 30; continue; fi   # not assigned in Platform yet
    SSH_PORT=$((TUNNEL_PORT + 1000)); GW_PORT=$((TUNNEL_PORT + 2000))
    for host in $(addresses); do
      started=$(date +%s)
      ssh -N -i "$DATA/ssh/id_ed25519" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes \
        -o UserKnownHostsFile="$DATA/ssh/known_hosts" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes -o HostKeyAlias=paseo-tunnel \
        -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=20 \
        -o ForwardAgent=no -o ForwardX11=no -o RequestTTY=no -p "$TUNNEL_SSH_PORT" \
        -R "127.0.0.1:$SSH_PORT:127.0.0.1:$LOCAL_SSH_PORT" -R "127.0.0.1:$GW_PORT:127.0.0.1:$BRAIN_PORT" \
        "paseo-exit@$host" 2>/dev/null || true
      ran=$(( $(date +%s) - started )); [ "$ran" -ge 60 ] && delay=5
      log "tunnel to $host closed after ${ran}s"
    done
    log "tunnel: again in ${delay}s"
    sleep "$delay"; delay=$((delay * 2)); [ "$delay" -gt 300 ] && delay=300
  done
}
tunnel &

export BOX_API_URL="$PASEO/api/box/v1" PASEO_DATA_DIR="$DATA" PASEO_ACCESS_DIR="$ACCESS"
exec node /opt/paseo-gateway/main.mjs
