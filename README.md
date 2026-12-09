# Holdfast

Watch and run a resin printer on your own network, from your phone or your desktop.
Free and open source (Apache-2.0).

Holdfast works with the **Anycubic Photon P1** in LAN mode. It is an unofficial tool, not affiliated with or
endorsed by Anycubic.

## What it does

- **Watch:** live camera, layer and percent, time left, resin temperature, print settings, peel force per layer.
- **Honest about the end:** the printer's "finished" is never shown as success. Holdfast photographs the plate
  and asks you: *did it stick?* The next print can't start until someone answers.
- **Send:** upload a sliced `.pp1` file with checks (whole file, safe bottom layers, never overwrite), then start it
  only after a person approves on their phone or browser.

## How it works

One small always-on program, the **bridge**, is the only thing that talks to the printer (the printer accepts one
connection at a time). The web app, the command line and (later) Claude connect to the bridge.

```
printer  <-- one connection -->  bridge (127.0.0.1)  <-- HTTPS on your private network -->  phone / desktop
```

## Status

Early. Phase 0 (protocol + fake printer) is done; the dashboard is being built against the fake printer.
No real printer is contacted by any test.

## Layout

| Folder | What |
|---|---|
| `packages/protocol` | Handshake, MQTT client, allowlist, `.pp1` checks, redaction. `bin/direct.mjs` is the one-shot command-line tool. |
| `packages/fake-printer` | A fake printer (HTTP, signed login, TLS MQTT, camera) for tests and demo mode. |
| `scripts/scrub-check.mjs` | Fails if private addresses, keys, print files or private names would be committed. |

## Develop

Needs Node 24+ and `openssl` (for the fake printer's throwaway certificate).

```
npm test          # all tests, against the fake printer
npm run scrub     # privacy check
```

## Credits

The LAN protocol is documented by [modrzew/hass-anycubic-photon-p1](https://github.com/modrzew/hass-anycubic-photon-p1)
(MIT). See `NOTICE`.
