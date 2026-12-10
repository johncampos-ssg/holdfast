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
- Agents: an MCP server built into the bridge (agents can look, pause and ask; never start), and a Claude Code
  plugin with a skill and shortcuts.
- Demo mode with a built-in pretend printer.
- A menu (top right) with icons: Home, Send, Prints, Health, Connections. Pause stays outside it.
- Connections: the printer and every connected agent in one place; any number of agents at once; connect another
  agent, change the printer or disconnect from there.
- Health page: parts, vat film, UV hours, storage, camera and Wi-Fi, read again from the printer every 2 minutes;
  Home shows four of them at a glance.
