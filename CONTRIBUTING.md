# Contributing to Holdfast

Thanks for helping. Holdfast drives a machine that cures resin with UV light, so a few rules matter more than
anything else.

## The safety rules (never change these)

- **A person approves every start.** No code path, setting or agent may start, resume or stop a print without the
  owner in the app.
- **Pause is always allowed**, for everyone, with no PIN and no confirmation.
- **Never send** file delete, firmware update, axis moves, release-film reset, "ignore warning" or exposure tests to
  the printer. The allowlist in `packages/protocol/src/constants.mjs` is the only way out.
- **Uploads never overwrite and never retry** on their own.
- **"Finished" is never success.** After a print, the owner answers "Did it stick?" before the next start.
- **Keep the bottom-layer check.** Weak bottom layers need the owner to type the file name.

A change that weakens one of these won't be merged, however convenient.

## How to work

- Node 24+ and `openssl`; nothing to install. Run `node packages/bridge/src/main.mjs --demo` to see the app.
- **Tests run against the fake printer only.** Never point tests, scripts or examples at a real printer.
- Add a test for every bug fix and every new behaviour (`npm test`).
- Run `npm run scrub` before you push. It refuses private addresses, keys, print files and anything on your own
  private denylist (`~/.config/holdfast/scrub-denylist.txt`, one literal per line, never committed).
- No new dependencies without a strong reason: Holdfast uses Node's built-in modules only. Vendored files are pinned
  and checksum-verified.
- Plain words in the app: many owners aren't technical. Temperatures in °F.
- Design rules are in `DESIGN.md`; product rules in `PRODUCT.md`.

## Reporting problems

- Bugs and ideas: open an issue with the templates.
- Security problems: see [SECURITY.md](SECURITY.md). Please don't open a public issue.

By contributing you agree that your contribution is licensed under the Apache License 2.0.
