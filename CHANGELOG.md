# Changelog

## 0.1.0 (unreleased)

First public version. Made and tested for one printer: the Anycubic Photon P1 on firmware 5.0.7.5. Other
models are refused.

- Watch: live camera, progress, time left, resin temperature in °F, print settings, peel force, the part in 3D.
- The end of a print: an end photo with the light on, and a vat check after a stopped or failed print.
- Send: checked `.pp1` uploads (whole file, safe bottom layers, never overwrite), started only after a person ticks a
  checklist and holds Start.
- Time-lapses recorded by Holdfast, closing on the end photo.
- First-run setup: LAN mode steps, check the printer's address, connect and remember it.
- Two-step setup: the printer's IP address, then one prompt for your agent (Claude, ChatGPT, Gemini).
- Files: one list of everything ready to print. Files an agent sends (or you add) are checked and go onto the
  printer straight away when it's free, never retried; you pick one and press Print. USB stick files are listed, and
  files other apps put on the printer are shown. Agents no longer ask to start or hand out links.
- The plate is clear: after a finished print, one tap resets Home for the next print; the print stays in Prints.
- The agent prompt says Holdfast is already running, has the agent test the address first, and tells it to stop and
  say so if it can't connect (never another way to the printer), if it needs a restart, or if it runs in the cloud.
- Agents: an MCP server built into the bridge (agents can look, pause and ask; never start), and a Claude Code
  plugin with a skill and shortcuts.
- Demo mode with a built-in pretend printer.
- From Anycubic's own P1 instructions: the resin temperature note knows the heater keeps 68-86 °F while printing and
  warns below 68 °F; the start screen notes big resin jobs (the level is checked only once) and resin still above
  104 °F; Smart features note that solid prints can take 20-50% longer; after a finished print, the after-each-use
  steps; a maintenance schedule (rails monthly, Z screw every 3 months, film when asked) with Done today; a tip to
  reserve the printer's address; pausing shows the plate 40 mm up in 3D.
- A menu (top right) with icons: Home, Send, Prints, Health, Connections. Pause stays outside it.
- Connections: the printer and every connected agent in one place; any number of agents at once; connect another
  agent, change the printer or disconnect from there.
- Health page: parts, vat film, UV hours, storage, camera and Wi-Fi, read again from the printer every 2 minutes;
  Home shows four of them at a glance.
