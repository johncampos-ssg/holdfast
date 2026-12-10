# Holdfast

Watch and run an **Anycubic Photon P1** resin printer on your own network, from your phone or your desktop.
Free and open source (Apache-2.0). Unofficial: not affiliated with or endorsed by Anycubic.

## One printer, on purpose

Holdfast is made for **one printer: the Anycubic Photon P1, on firmware 5.0.7.5**. That's the printer it was built
and tested with: a single P1 in a home workshop.

**It is not for Anycubic printers in general.** Not the Photon P1 Max, the Mono or M series, the Kobra, or anything
else. Setup refuses other models, because their commands and reports differ and nobody has tested them. Other P1
firmware versions may work but haven't been tested; the app tells you when yours is different.

What has run on that printer: the LAN connection, status and temperatures, the camera, and uploading and starting
prints with the safety checks, through the command-line tool Holdfast grew from. The full app's always-on connection
is being proven on it now. Everything is also covered by automated tests against a built-in pretend printer.

> **Status: early.** Watch your first prints, and keep your hand near Pause.

## What it does

- **Watch:** live camera, layer and percent, time left, resin temperature, print settings, peel force per layer, and
  the real part (decoded from the sliced file) growing in 3D.
- **Honest about the end:** the printer's "finished" is never shown as success. Holdfast photographs the plate and
  asks you: *did it stick?* The next print can't start until someone answers.
- **Send:** add a sliced `.pp1` file with checks (whole file, safe bottom layers, never overwrite), then start it only
  after a person ticks a checklist and holds Start.
- **Time-lapse:** Holdfast records its own time-lapse of every print, closing on the end photo.
- **Claude:** Claude can watch, pause and *ask* to start a print, alongside the app (see below).

## Try it in two minutes (no printer needed)

Needs [Node.js](https://nodejs.org) 24 or newer, `openssl`, and (for the camera and time-lapses) `ffmpeg`.

```
git clone https://github.com/johncampos-ssg/holdfast.git
cd holdfast
node packages/bridge/src/main.mjs --demo
```

Open http://127.0.0.1:8765. The header says "Demo printer (pretend, not your P1)" so it can't be mistaken for a real
one. There is nothing to install: Holdfast has no dependencies.

## Set up with your printer

1. On the printer's touchscreen, open the network settings and turn on **LAN mode**. The printer and the computer
   running Holdfast must be on the same network. Holdfast needs no cloud account.
2. Note the printer's IP address from the same screen. Reserving it in your router (a DHCP reservation) keeps it from
   changing.
3. Start the bridge on an always-on computer:

   ```
   node packages/bridge/src/main.mjs --listen <this computer's home-network address>
   ```

4. Open `http://<that address>:8765` on your phone or computer. With no printer saved, the app opens on its setup
   page: type the printer's address, press **Check**, then **Use this printer**. A check only asks the printer what it
   is, so it never takes the printer's one connection.
5. The first time you approve a print, answer "Did it stick?" or change a setting, the app asks you to **choose an
   owner PIN**. Choosing it needs the **setup code** the bridge printed when it started (in its terminal, or in its
   service log), which proves you can reach that computer. After that you type only the PIN, once on each phone or
   computer. It keeps other programs on your network, Claude included, from starting prints. **Pause never needs
   it.** Forgot it? Stop the bridge, run it once with `--reset-pin`, and start it again for a new setup code.

The printer allows one app at a time. While Holdfast is connected, the Anycubic app and slicer can't reach it over
LAN; use **Disconnect** at the bottom of the app when you need them.

### Reaching it away from home, and alerts

Holdfast never belongs on the public internet: it only answers private addresses (home network, Tailscale, the
computer itself) and refuses anything that looks like it came through a public tunnel.

- **On your home network:** `--listen <home-network address>`, as above.
- **Away from home:** use a private network such as Tailscale, then open the same address.
- **Lock-screen alerts and "Add to Home Screen"** need an `https` address. Put a private HTTPS proxy in front of the
  bridge, for example `tailscale serve` or Caddy, listening on `127.0.0.1`, and tell Holdfast the name you'll use:
  `--host <that name>`. Set `HOLDFAST_PUSH_SUBJECT` to a contact address of yours (`mailto:you@example.com`):
  Apple's push service needs a real one.

### Options

| Option | Environment | What |
|---|---|---|
| `--listen <address>` | `HOLDFAST_LISTEN` | Address to listen on (default `127.0.0.1`). Private addresses only. |
| `--port <n>` | `HOLDFAST_PORT` | Port (default `8765`). |
| `--data <folder>` | `HOLDFAST_DATA` | Where prints, photos, time-lapses and settings are kept. |
| `--host <name>` | `HOLDFAST_HOSTS` | Extra names the app is reached by (repeatable / comma separated). |
| `--printer <address>` | `HOLDFAST_PRINTER` | Printer address, instead of the setup page. |
| `--demo` | | Run against the built-in pretend printer. |
| `--reset-pin` | | Clear the owner PIN and exit. |
| | `HOLDFAST_PUSH_SUBJECT` | Contact for Web Push (`mailto:` or `https:`). |
| | `HOLDFAST_PLUGIN_SOURCE` | Where your Claude plugin comes from, shown on the Connect Claude page. |
| | `HOLDFAST_IMPORT_DIR` | A folder on the bridge's computer that Claude may add files from without the plugin. |

## How it works

One small always-on program, the **bridge**, is the only thing that talks to the printer, because the printer accepts
one connection at a time. The web app and Claude both talk to the bridge, so they work at the same time.

```
printer  <-- one connection -->  bridge  <-- your private network -->  phone / desktop / Claude
```

## Connect Claude

**With the plugin (recommended).** In Claude Code:

```
/plugin marketplace add johncampos-ssg/holdfast
/plugin install holdfast@holdfast
```

Then say "Connect to Holdfast at <bridge address>". Claude shows a short code, the app shows the same code, and you
press **Allow**. No key is typed or shown. The plugin brings:
- the Holdfast tools, through a small connector that runs next to Claude (`plugin/server/holdfast-mcp.mjs`, Node 18+,
  no dependencies), so files on Claude's own computer can be checked and added;
- a skill that teaches Claude the print loop, how to read a file report, how to judge an end photo, and what to do
  after a failure;
- shortcuts: `check-print`, `start-print`, `print-finished`, `print-failed`.

**Without the plugin**, any MCP client can use the bridge's built-in server at `/mcp` (Streamable HTTP): make a key in
the app (Connect Claude, then "Without the plugin") and add it as a bearer header.

What Claude can do: read the status, take a camera photo, check and add files, read past prints, switch the light and
pause. It can only *ask* to start a print; the request appears in the app, and nothing starts until a person ticks
the checklist and holds Start. Approving, "Did it stick?", setup, pairing and keys need the owner PIN, which Claude
never has. Keys are stored hashed; remove one in the app at any time and Claude is told to connect again.

## Layout

| Folder | What |
|---|---|
| `packages/protocol` | Handshake, MQTT client, allowlist, `.pp1` checks, redaction. `bin/direct.mjs` is a one-shot command-line tool. |
| `packages/fake-printer` | A fake printer (HTTP, signed login, TLS MQTT, camera) for tests and demo mode. |
| `packages/bridge` | The bridge: the one printer connection, the state, the API, camera, time-lapses, alerts and the MCP server. |
| `packages/web` | The app (plain HTML, CSS and ES modules; three.js vendored). |
| `plugin` | The Claude Code plugin: connector, skill and shortcuts. `.claude-plugin/marketplace.json` lists it. |
| `scripts/scrub-check.mjs` | Fails if private addresses, keys, print files or private names would be committed. |

## Develop

Needs Node 24+ and `openssl` (for the fake printer's throwaway certificate). No `npm install`: there are no
dependencies.

```
npm test          # all tests, against the fake printer; no real printer is ever contacted
npm run scrub     # privacy check
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the rules that keep printers and people safe.

## Credits

The LAN protocol is documented by [modrzew/hass-anycubic-photon-p1](https://github.com/modrzew/hass-anycubic-photon-p1)
(MIT). The layer-image format is described in [UVtools](https://github.com/sn4k3/UVtools). See `NOTICE`.
