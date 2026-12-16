# Paseo for Home Assistant

Home Assistant add-ons for [Paseo](https://paseocrm.com).

## Paseo WhatsApp gateway

Runs an office's WhatsApp numbers for Paseo on the office's own Home Assistant box. It only dials out to Paseo (HTTPS);
nothing listens on the office network.

This repository holds only the add-on's small starter. The gateway program itself is downloaded from Paseo by a box that
Paseo has assigned, and is checked against Paseo's release signature (`paseo_gateway/allowed_signers` is the public half
of that key). No secrets live here.

**Install:** Settings → Apps → App store → ⋮ → Repositories → add `https://github.com/PaseoCrm/home-assistant` → install **Paseo WhatsApp gateway** →
Start. The box then appears in Paseo's Platform, waiting to be assigned.
