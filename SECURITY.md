# Security

Holdfast controls a machine that cures resin with UV light. Please report security problems privately through
GitHub's "Report a vulnerability" (Security tab), not in a public issue.

## Design rules

- The bridge listens on 127.0.0.1 only. Remote access goes through a private HTTPS proxy on your own network
  (for example `tailscale serve`). Never expose it to the public internet; the bridge refuses requests from public
  addresses.
- Only the bridge talks to the printer. The printer accepts one connection at a time.
- A print can only be started by a person approving it in the app. Agents can only ask.
- Pause is always allowed.
- Never sent to the printer, whatever the request: file delete, firmware update, axis moves, release-film reset,
  "ignore warning", UV exposure tests.
- The printer's serial, device id, address, MAC and tokens are redacted from every log line.
