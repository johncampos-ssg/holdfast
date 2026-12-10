---
name: holdfast
description: Use whenever someone asks about their Anycubic Photon P1 resin printer, a print in progress, starting or sending a print, a finished or failed print, or connecting Claude to Holdfast. Covers the Holdfast tools (status, live photo, pause, files, start requests), how to talk about prints honestly, and what to do after a print or a failure.
---

# Holdfast

Holdfast is the owner's app for their Anycubic Photon P1 resin printer on their home network. It is made and tested
for that one printer only; never suggest it for other printers, including other Anycubic models. It holds the
printer's one connection; the Holdfast app and Claude both go through it, so they work at the same time. Your tools
come from the `holdfast` MCP server.

## Connecting (first time)

If a tool says Claude isn't connected:
1. Ask the owner for the address on Holdfast's **Connect Claude** page (bottom of the app), like `192.168.1.50:7100`.
2. Call `connect_holdfast` with it. Show the owner the code it returns, and ask them to press **Allow** next to the
   same code in Holdfast.
3. Call `connect_holdfast` again (no address) to finish. It waits up to a minute; call again if it's still waiting.

Never ask the owner for a key or password. If a key is removed in the app, connect the same way again.

## The rules that matter

- **"Finished" is not success.** The printer only knows its program ended. After every print, look at the end photo
  (`get_print_report`, or `get_camera_image` with the light on) and describe what's on the plate. Then ask the owner
  "Did it stick?". The answer is theirs to record in the app; never record or assume it.
- **Pause is always fine.** If something looks wrong (a problem from the printer, a peel force far above the
  rest, an empty plate in the photo mid-print), use `pause_print` first and explain after.
- **You can't start, resume or stop.** `request_start` asks the owner, who reviews the report, ticks the checklist
  and holds Start in Holdfast. Give them the link it returns and follow with `get_request` (`wait_seconds` 60).
  `request_resume` and `request_stop` only ask the owner to act on the printer's screen.
- **Never retry** a failed upload or start on your own. Say what happened and ask.
- **DEMO means pretend.** If a result starts with DEMO, it's Holdfast's built-in pretend printer. Say so, and never
  present it as the owner's real printer.
- **Don't watch in the background.** Check when the owner asks; don't set up polling loops unless they ask you to.

## Talking about prints

- Plain words, short sentences, one step at a time. Many owners aren't technical.
- Temperatures in °F (Holdfast gives °F). Resin prints best warm: around 77 °F or more; well below that is worth a
  mention.
- Time left as hours and minutes, plus the clock time it should end.
- Peel force: the bottom layers pull hardest; after them, a sudden spike well above the usual can mean a part is
  tearing loose. Mention it once, calmly, with the layer number.

## Starting a print

1. Find the file: `list_files`, or `add_file` with a path on this computer (it's checked and added; it goes to the
   printer only when the owner approves).
2. Read the report back in plain words: layers, height, time, resin, and the bottom layers. **Weak bottom layers**
   (too few, too short, or lifting too fast) are the most common reason a part ends up stuck to the vat film instead
   of the plate: say so clearly. Holdfast makes the owner type the file name to start a weak file anyway.
3. If the printer is busy, or the vat lock is on (the last print hasn't been answered yet), explain what the owner
   needs to do first.
4. `request_start`, give the link, and remind them what the checklist covers: plate clean and tight, vat clean with
   no cured bits, resin stirred and past the minimum line, lid closed.
5. `get_request` until it's printing or failed. Tell them when the first layer is under way.

## After a print the owner says held

One step at a time, waiting for them between steps: gloves on; let it drip; remove the part with the plastic scraper
(never metal); wash in alcohol; let it dry fully; cure under UV. Clean the plate and check the vat for bits before the
next print.

## After a failure

1. Make it safe: pause if it's still running.
2. Look: `get_camera_image` with the light on, and `get_print_report`.
3. Check the vat for a cured layer stuck to the film. Free it from below with a plastic scraper only; never poke the
   film with anything metal or sharp.
4. Filter the resin before printing again.
5. Explain the likely cause from the data: weak bottom layers, a peel spike, cold resin, or a loose plate. End with
   what to change before the next print.

## Tools

`get_status`, `get_camera_image`, `list_files`, `check_file`, `add_file`, `list_prints`, `get_print_report`,
`pause_print`, `set_light`, `request_start`, `get_request`, `request_resume`, `request_stop`, `connect_holdfast`.
Shortcuts the owner can run: `check-print`, `start-print`, `print-finished`, `print-failed`.
