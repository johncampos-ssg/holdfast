# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack
Plain HTML, CSS and JavaScript modules served by the bridge; no build step. three.js (vendored, pinned) for the 3D view.
Bridge: Node 24+, built-in modules only (node:sqlite, node:http). Chosen by the owner's brief: web app first, phone and desktop.

## Users
Owners of an Anycubic Photon P1 resin printer, checking a print from a phone (often away from home, glancing
between other things) or from a desktop next to the printer. Many aren't technical. They install Holdfast from GitHub
and may use Claude alongside it.

## Product Purpose
Watch a resin print honestly and send prints safely, on the owner's own network. Success: the owner sees the camera,
the progress (0-100%), the temperature, the print settings and the printer's state at a glance, and never mistakes the
printer's "finished" for "the part held".

## Positioning
When a print ends, Holdfast photographs the raised plate with the light on and closes its own time-lapse on that
photo, so the owner sees how it came out. After a stopped or failed print, it asks for a vat check before the next
start. It also shows the real part,
decoded from the sliced file's own layers, growing in 3D as layers are reported.

## Operating Context
- A home network, reached away from home through a private network such as Tailscale. One always-on bridge holds the
  printer's single connection; the app and Claude both go through it. Resin printing: bottom layers, peel force, vat film, wash and cure.
- Safety facts that are never switchable: a person approves every start; pause is always allowed; no file delete,
  firmware update or axis moves; uploads never overwrite or retry; weak bottom layers are refused unless the file name is typed.

## Capabilities and Constraints
- Watching, sending with approval, time-lapses, first-run setup and Claude (MCP and a Claude Code plugin) are built and
  tested against the fake printer. Use on real printers is new.
- Peel force has no known unit: shown raw.
- Temperatures in °F.
- Alerts (Web Push) need an https address: a private HTTPS proxy in front of the bridge.
- Setup is two steps: the printer's IP address, then a prompt for the owner's agent (Claude, ChatGPT, Gemini).
- Holdfast is the one connection to the printer and shares it: any number of agents can be connected at once. Connections (bottom of Home, also in the menu) shows the printer and every agent, and is where you connect another agent, change the printer or disconnect.
- One printer per Holdfast. A second printer would be a second Holdfast; one app for several printers is not built yet.

## Brand Commitments
- Name: Holdfast. No other brand name, maker name or person appears in the app or the repo.
- The maker's product names appear only as a plain description ("Anycubic Photon P1"), never as a logo.
- Look: white page, one black slab, Big Shoulders Display 200 for big numbers, Inter for everything else, a 7 px
  rounded bar shape, colour only when the print needs a person.

## Evidence on Hand
No users, testimonials or metrics yet; none may be invented.

## Product Principles
1. Honest over reassuring: "finished" is never success.
2. A person approves anything that starts UV.
3. The safe direction is always one tap: pause.
4. Plain words a non-technical owner understands.
5. Quiet until something needs attention.
