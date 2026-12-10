# Security

Holdfast controls a machine that cures resin with UV light. Please report security problems privately through
GitHub's **Report a vulnerability** button (Security tab), not in a public issue. We aim to answer within a week.

## Design rules

- **Private networks only.** The bridge answers loopback, home-network and Tailscale addresses, and refuses public
  ones and anything that arrives through a public tunnel (Tailscale Funnel). Never put it on the public internet.
  Reach it on your home network (`--listen <home-network address>`) or through a private HTTPS proxy on
  `127.0.0.1` (`tailscale serve`, Caddy) with `--host <name>`.
- **DNS rebinding and other websites.** Requests must name the bridge by a literal private address, `localhost`, or
  a name listed with `--host`. Writes must come from the app's own page (Origin check).
- **A person, not a program, starts prints.** Approving a start, answering "Did it stick?", setup, connection,
  resume, stop, pairing and agent keys need an owner session, made by typing the owner PIN once on a device
  (an `HttpOnly`, `SameSite=Strict` cookie, `Secure` behind an HTTPS proxy). Choosing the first PIN also needs a
  one-time setup code that the bridge shows only in its own terminal or service log. Wrong guesses slow down after
  five tries. Agents (Claude) never see the PIN; their keys are refused on those actions.
- **Pause is always allowed.**
- **Only the bridge talks to the printer.** The printer accepts one connection at a time.
- **Never sent to the printer, whatever the request:** file delete, firmware update, axis moves, release-film reset,
  "ignore warning", UV exposure tests, any light but the white camera light.
- **Uploads never overwrite and never retry.** Files are checked before anything is sent, with limits on size and
  on what a crafted file can make the bridge allocate.
- **Secrets stay out of logs.** The printer's serial, device id, address, MAC, tokens and agent keys are redacted from
  every log line. Agent keys and owner sessions are stored only as hashes.

## Known limits

- Anyone who can run commands on the bridge's computer can read its data folder, including session hashes and the
  printer's address. Keep that computer to yourself.
- The app is served over plain HTTP on a home network unless you put an HTTPS proxy in front of it.
