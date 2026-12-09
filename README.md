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

## Set up

1. On the printer's touchscreen, open the network settings and turn on **LAN mode**. The printer and the computer
   running Holdfast must be on the same network. Holdfast needs no cloud account.
2. Note the printer's IP address from the same screen. Reserving it in your router (a DHCP reservation) keeps it
   from changing.
3. Start the bridge (needs Node 24+, and ffmpeg for the camera and time-lapses):

   ```
   node packages/bridge/src/main.mjs --listen <this computer's LAN address>
   ```

4. Open `http://<that address>:8765` on your phone or computer. With no printer saved, the app opens on its setup
   page: type the printer's address, press **Check**, then **Use this printer**. A check only asks the printer what
   it is (`GET /info`), so it never takes the printer's one connection.

Want to look first? `--demo` runs everything against a built-in pretend printer.

The printer allows one app at a time. While Holdfast is connected, the Anycubic app and slicer can't reach it over
LAN; use **Let go** in the app when you need them.

## Status

Watching, sending with approval, time-lapses and first-run setup work against the fake printer. The first
real-printer test is still to come. No real printer is contacted by any test.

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
