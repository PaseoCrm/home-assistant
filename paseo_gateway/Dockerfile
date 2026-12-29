# Paseo WhatsApp gateway — Home Assistant add-on image (design §8). The add-on is the thin, rarely-changing part: the
# launcher (rescue core), its sshd, the tunnel, Paseo's release key — plus a FACTORY gateway version baked in, so a new
# box works before its first update. The gateway versions themselves arrive signed from Paseo (launcher.mjs).
# Built by gateway/paseo-gateway/build.sh (it puts the factory bundle in ./factory first). node:22-alpine = the same
# base as the gateway bundle (its native modules — sharp, node-datachannel later — match).
# Always Node 22 on Alpine, whatever BUILD_FROM Home Assistant passes: its Supervisor may ignore build.yaml and hand
# its own base (s6-overlay, no Node) — that build ran but failed at start with "node: not found" (owner's HA, 13/12/2026).
FROM node:22-alpine
# paseo (the console: sshd's ForceCommand runs it, so it needs a real shell) and support (the shell): no password at
# all ('*' — a locked '!' account is refused by sshd even with a key or a certificate).
RUN apk add --no-cache openssh-client openssh-server openssh-keygen jq tar tini \
 && adduser -D -H -h /tmp -s /bin/sh paseo && adduser -D -H -h /tmp -s /bin/sh support \
 && sed -i -E 's/^(paseo|support):[^:]*:/\1:*:/' /etc/shadow \
 && grep -Eq '^paseo:\*:' /etc/shadow && grep -Eq '^support:\*:' /etc/shadow
# The whole folder: the launcher's files, and factory/ when build.sh put a gateway version there. Without one (Home
# Assistant building this folder itself), the launcher's first job is to download the signed version from Paseo.
COPY . /opt/paseo-gateway/
RUN chmod 0755 /opt/paseo-gateway/run.sh /opt/paseo-gateway/console.mjs && rm -rf /opt/paseo-gateway/test \
 && grep -q '^paseo-release ' /opt/paseo-gateway/allowed_signers
VOLUME ["/data"]
# One gateway per business on this device (supervisor.mjs → run.sh each); one business = run.sh alone, as before.
# tini: the parts of a business that was started again are cleaned up (nobody else is their parent then).
CMD ["/sbin/tini", "--", "node", "/opt/paseo-gateway/supervisor.mjs"]
