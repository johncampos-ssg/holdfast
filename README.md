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
- **The end of a print:** Holdfast photographs the raised plate with the light on, so you can see how it came out,
  and keeps a time-lapse of the whole print. After a stopped or failed print it asks you to check the vat first.
- **Files:** every file ready to print in one list. A sliced `.pp1` is checked (whole file, safe bottom layers) and
  goes onto the printer as soon as it's added, when the printer is free (never overwriting). Pick one and press
  Print; it starts only after a person ticks a checklist and holds Start. Files on the USB stick are listed too.
- **The plate is clear:** after a print, one tap and Home is ready for the next one. The print stays in Prints.
- **Time-lapse:** Holdfast records its own time-lapse of every print, closing on the end photo.
- **Claude:** Claude can watch, pause when you ask, and send files to the printer, alongside the app (see below).

## Try it in two minutes (no printer needed)

Needs [Node.js](https://nodejs.org) 24 or newer, `openssl`, and (for the camera and time-lapses) `ffmpeg`.

```
git clone https://github.com/johncampos-ssg/holdfast.git
cd holdfast
node packages/bridge/src/main.mjs --demo
```

Open http://127.0.0.1:7100. The header says "Demo printer (pretend, not your P1)" so it can't be mistaken for a real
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

4. Open `http://<that address>:7100` on your phone or computer. Setup has two steps:
   1. **Enter your printer's IP address** and press **Connect**.
   2. **Send the prompt to your favorite agent** (Claude, ChatGPT, Gemini). Press **Copy**, and
      paste it into your agent's app on your computer. It connects itself, then you can just ask it how your print is
      going.

The printer takes one connection at a time. Holdfast holds it and shares it: the app on every phone and computer,
and every agent you connect, all at once. The **Connections** section at the bottom of the app shows the printer and
your agents. From there you can connect another agent, change the printer's address (or switch to a different P1),
or **Disconnect** if you want to use the Anycubic app instead.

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
| `--port <n>` | `HOLDFAST_PORT` | Port (default `7100`). |
| `--data <folder>` | `HOLDFAST_DATA` | Where prints, photos, time-lapses and settings are kept. |
| `--host <name>` | `HOLDFAST_HOSTS` | Extra names the app is reached by (repeatable / comma separated). |
| `--printer <address>` | `HOLDFAST_PRINTER` | Printer address, instead of the setup page. |
| `--demo` | | Run against the built-in pretend printer. |
| | `HOLDFAST_PUSH_SUBJECT` | Contact for Web Push (`mailto:` or `https:`). |
| | `HOLDFAST_IMPORT_DIR` | A folder on the bridge's computer that Claude may add files from without the plugin. |

## How it works

One small always-on program, the **bridge**, is the only thing that talks to the printer, because the printer accepts
one connection at a time. The web app and Claude both talk to the bridge, so they work at the same time.

```
printer  <-- one connection -->  bridge  <-- your private network -->  phone / desktop / Claude
```

## Agents (Claude, ChatGPT, Gemini)

Step 2 of Setup gives you one prompt for any agent that can use MCP tools. It holds Holdfast's address and tells the
agent how to add Holdfast as an MCP server (Streamable HTTP at `/mcp`). There's no key to copy: each agent's app says
its own name when it connects, and Connections lists it ("Claude Code, active now"). Agents talk to Holdfast, never to the
printer, so you can connect as many as you like (Claude and ChatGPT together, or Claude Code on two computers) and
none of them knocks another off. Use **Connect another agent** under Connections to get the prompt again.

The prompt carries the command for each common app, so whichever agent reads it uses its own (replace the address
with yours):

| App | How it adds Holdfast |
|---|---|
| Claude Code | `claude mcp add --transport http holdfast http://<address>:7100/mcp` |
| Codex (OpenAI's app for your computer) | `codex mcp add holdfast --url http://<address>:7100/mcp` |
| Gemini CLI | `gemini mcp add --transport http holdfast http://<address>:7100/mcp` |
| Cursor and other MCP apps | in the MCP settings, under `"mcpServers"`: `"holdfast": { "url": "http://<address>:7100/mcp" }` |

Agents can check the printer, take camera photos, read past prints, check and add files, switch the light, and pause when you ask them to. Holdfast never nudges you
to pause and check on a print; that's your call.
They can send files: each one shows up on the Files page and goes onto the printer, ready to print. Only you start a
print, from the app, after the checklist and hold Start. Starting a print and setup come only from the app's own page,
never from an agent.

Use your agent's app on your computer (Claude Code, Codex, Gemini CLI or a desktop app with MCP); a chat in a web
browser can't reach your home network.

**For Claude Code there's also a plugin** with a skill and shortcuts (`check-print`, `start-print`, `print-finished`,
`print-failed`), and it can send files from your computer: `/plugin marketplace add johncampos-ssg/holdfast`, then
`/plugin install holdfast@holdfast`. Give it the same prompt.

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
