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
LAN; use **Disconnect** at the bottom of the app when you need them.

## Connect Claude

Claude works through the bridge's one connection, so the app and Claude run at the same time and neither knocks the
other off.

**With the plugin (recommended).** In Claude Code:

```
/plugin marketplace add <owner>/holdfast
/plugin install holdfast@holdfast
```

Then say "Connect to Holdfast at <bridge address>". Claude shows a short code, the app shows the same code, and you
press **Allow**. No key is typed or shown. The plugin brings:
- the Holdfast tools, through a small connector that runs next to Claude (`plugin/server/holdfast-mcp.mjs`, Node 18+,
  no dependencies), so files on Claude's own computer can be checked and added;
- a skill that teaches Claude the print loop, how to read a file report, how to judge an end photo, and what to do
  after a failure;
- shortcuts: `check-print`, `start-print`, `print-finished`, `print-failed`.

**Without the plugin**, any MCP client can use the bridge's built-in server at `/mcp` (Streamable HTTP): make a key
in the app (Connect Claude, then "Without the plugin") and add it as a bearer header.

What Claude can do: read the status, take a camera photo, check and add files, read past prints, switch the light
and pause. It can only *ask* to start a print; the request appears in the app, and nothing starts until a person
ticks the checklist and holds Start. Agent keys are refused on approval, verdicts, setup, pairing and key management.
Keys are stored hashed; remove one in the app at any time and Claude is told to connect again.

## Status

Watching, sending with approval, time-lapses, first-run setup and Claude (MCP) work against the fake printer. The
first real-printer test is still to come. No real printer is contacted by any test.

## Layout

| Folder | What |
|---|---|
| `packages/protocol` | Handshake, MQTT client, allowlist, `.pp1` checks, redaction. `bin/direct.mjs` is the one-shot command-line tool. |
| `packages/fake-printer` | A fake printer (HTTP, signed login, TLS MQTT, camera) for tests and demo mode. |
| `packages/bridge` | The bridge: the one printer connection, the state, the API, camera, time-lapses, alerts and the MCP server. |
| `packages/web` | The app (plain HTML, CSS and ES modules; three.js vendored). |
| `plugin` | The Claude Code plugin: connector, skill and shortcuts. `.claude-plugin/marketplace.json` lists it. |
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
