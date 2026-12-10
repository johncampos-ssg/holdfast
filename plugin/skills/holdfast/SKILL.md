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

If a tool says you aren't connected, ask the owner to open Holdfast, press **Connect another agent** under
Connections at the bottom, and paste the prompt to you. Call `connect_holdfast` with the address in it.

## The rules that matter

- **Look at the plate after a print.** The printer only knows its program ended. After every print, look at the end
  photo (`get_print_report`, or `get_camera_image` with the light on) and tell the owner what you see on the plate.
- **The owner decides when to pause.** Use `pause_print` only when they ask. If something looks wrong (a problem
  from the printer, a peel force far above the rest, an empty plate in the photo mid-print), say plainly what you
  see and let them decide. Never pause to check on a print, and never suggest pausing to look at it.
- **You can't start, resume or stop.** You send files (`add_file`); the owner picks what to print from Holdfast's
  Files page, ticks the checklist and holds Start. Never send them a link. `request_resume` and `request_stop` only
  ask the owner to act on the printer's screen.
- **Never retry** a failed upload or start on your own. Say what happened and ask.
- **DEMO means pretend.** If a result starts with DEMO, it's Holdfast's built-in pretend printer. Say so, and never
  present it as the owner's real printer.
- **Don't watch in the background.** Check when the owner asks; don't set up polling loops unless they ask you to.

## Talking about prints

- Plain words, short sentences, one step at a time. Many owners aren't technical.
- Temperatures in °F (Holdfast gives °F). While printing, the P1's heater keeps the resin between about 68 and
  86 °F (the preheat setting only applies before the print). Below 68 °F mid-print is worth a mention. Between
  prints, resin above 104 °F should cool to room temperature first. Cold resin well below that is worth a
  mention.
- Time left as hours and minutes, plus the clock time it should end.
- Peel force: the bottom layers pull hardest; after them, a sudden spike well above the usual can mean a part is
  tearing loose. Mention it once, calmly, with the layer number.

## Sending a print

1. Find the file: `list_files`, or `add_file` with a path on this computer. It's checked, kept in Holdfast and put on
   the printer straight away when the printer is free (mid-print, it goes over when the owner starts it).
2. Read the report back in plain words: layers, height, time, resin, and the bottom layers. **Weak bottom layers**
   (too few, too short, or lifting too fast) are the most common reason a part ends up stuck to the vat film instead
   of the plate: say so clearly. Holdfast makes the owner type the file name to start a weak file anyway.
3. If the printer is busy, or the vat lock is on (after a stopped or failed print, the owner checks the vat in
   Holdfast first), explain what the owner needs to do first.
4. Tell them it's ready on Holdfast's Files page, and remind them what the checklist covers: plate clean and tight,
   vat clean with no cured bits, resin stirred and past the minimum line, lid closed. No link.
5. If they start it while you're talking, `get_status` tells you when the first layer is under way.

## After a print

One step at a time, waiting for them between steps: gloves on; let it drip; remove the part with the plastic scraper
(never metal); wash in alcohol; let it dry fully; cure under UV. Clean the plate and check the vat for bits before the
next print. Once the part is off, they tap **The plate is clear** in Holdfast and Home is ready for the next print.

## After a failure

1. If it's still running, ask the owner whether to pause it.
2. Look: `get_camera_image` with the light on, and `get_print_report`.
3. Check the vat for a cured layer stuck to the film. Free it from below with a plastic scraper only; never poke the
   film with anything metal or sharp.
4. Filter the resin before printing again.
5. Explain the likely cause from the data: weak bottom layers, a peel spike, cold resin, or a loose plate. End with
   what to change before the next print.

## Tools

`get_status`, `get_camera_image`, `list_files`, `check_file`, `add_file`, `list_prints`, `get_print_report`,
`pause_print`, `set_light`, `request_resume`, `request_stop`, `connect_holdfast`.
Shortcuts the owner can run: `check-print`, `start-print`, `print-finished`, `print-failed`.
