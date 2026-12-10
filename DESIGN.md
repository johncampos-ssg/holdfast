---
name: Holdfast
description: Watch and run a resin printer from your phone. Honest about what the printer can't tell you.
colors:
  paper: "#ffffff"
  paper-dark: "#161618"
  soft: "#f5f6f7"
  soft-dark: "#212225"
  line: "#e3e5e8"
  line-dark: "#313338"
  muted: "#646970"
  muted-dark: "#9aa0a6"
  ink: "#202124"
  ink-dark: "#eef0f2"
  device: "#1a1a1a"
  device-dark: "#000000"
  on-device: "#f5f6f7"
  on-device-muted: "#a3a8ae"
  check-violet: "#5b3df5"
  check-violet-dark: "#9d8cff"
  paused-amber: "#9a5b00"
  paused-amber-dark: "#e3a64a"
  held-green: "#1e7d4f"
  held-green-dark: "#4cc38a"
  failed-red: "#c2352b"
  failed-red-dark: "#ff7a6e"
  offline: "#8a9096"
typography:
  display:
    fontFamily: "Big Shoulders, Inter, sans-serif"
    fontSize: "clamp(7.5rem, 15vw, 14rem)"
    fontWeight: 200
    lineHeight: 0.8
    letterSpacing: "-0.01em"
  title:
    fontFamily: "Big Shoulders, Inter, sans-serif"
    fontSize: "clamp(3.5rem, 7vw, 6rem)"
    fontWeight: 200
    lineHeight: 0.9
    letterSpacing: "0.005em"
  body:
    fontFamily: "Inter, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.5
  heading:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: 1.4
  label:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 500
    lineHeight: 1.3
  wordmark:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 500
    letterSpacing: "0.32em"
rounded:
  bar: "4px"
  control: "10px"
  slab: "20px"
  pill: "999px"
spacing:
  gap: "clamp(16px, 3vw, 32px)"
  panel-y: "24px"
  row: "10px"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    rounded: "{rounded.control}"
    padding: "10px 16px"
    height: "44px"
  button-quiet:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "10px 16px"
    height: "44px"
  slab:
    backgroundColor: "{colors.device}"
    textColor: "{colors.on-device}"
    rounded: "{rounded.slab}"
  segmented-control:
    backgroundColor: "rgb(255 255 255 / 0.1)"
    textColor: "{colors.on-device-muted}"
    rounded: "{rounded.pill}"
    height: "32px"
  input:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "10px 12px"
    height: "44px"
---

# Design System: Holdfast

## Overview

**Creative North Star: "A white sheet, one black slab, one very thin, very tall number."**

Holdfast is a tool you glance at from across the room and trust at 2 a.m. The page is quiet paper. The printer lives in one dark slab (3D, live camera, end photo, time-lapse). Progress is a single very thin, very tall number. Colour appears only when the print needs a person, and each colour means exactly one thing.

It is an Operate surface: scanability and honesty beat expression. When a print finishes, the end photo takes the stage and the headline turns violet. Brand lives in the precise details: the thin display numerals, hairline ledgers, the UV-violet flash on each new layer.

**Key Characteristics:**
- Hairline sections, never cards; facts are tables or ledgers, never tag clouds or pill bubbles.
- One dark object per screen (the slab); everything else is paper.
- Four state colours, each with one meaning; ink does the rest.
- Plain words for non-technical people; temperatures in °F.

## Colors

Monochrome paper-and-ink with four state colours that only appear when something needs a person.

### Primary
- **Ink** (#202124 / dark #eef0f2): text, numbers, filled progress bars, primary buttons.

### State colours (each means exactly one thing)
- **Check Violet** (#5b3df5 / dark #9d8cff): a finished print (the end-photo moment) and the UV flash in 3D. Never used as success.
- **Paused Amber** (#9a5b00 / dark #e3a64a): paused; settings that differ from the safe profile; the demo label.
- **Connected Green** (#1e7d4f / dark #4cc38a): the connected dot, an agent that is connected, and a successful setup.
- **Failed Red** (#c2352b / dark #ff7a6e): dropped part, error, blocked file, form errors.

### Neutral
- **Paper** (#ffffff / dark #161618): page.
- **Soft** (#f5f6f7 / dark #212225): empty bar track, quiet notices, the current tab.
- **Line** (#e3e5e8 / dark #313338): every hairline and divider.
- **Muted** (#646970 / dark #9aa0a6): labels, units, asides.
- **Device** (#1a1a1a / dark #000000): the slab. On-device text #f5f6f7, muted #a3a8ae.
- **Offline** (#8a9096): the big number and the dot when the printer can't be reached.

### Named Rules
**The One Meaning Rule.** A state colour is never decoration. If a colour shows, a person should be able to say what it means.

**The Violet Is Not Green Rule.** A finished print is violet, never green: the printer only knows its program ended.

## Typography

**Display Font:** Big Shoulders Display ExtraLight 200 (with Inter, sans-serif)
**Body Font:** Inter variable (with system-ui, -apple-system, Segoe UI, sans-serif)

**Character:** A very thin, very tall condensed display face for the few numbers that matter, against a calm, exact grotesque that does all the work. Tabular numerals everywhere.

### Hierarchy
- **Display** (200, clamp(7.5rem, 15vw, 14rem), 0.8): the progress percentage. Unit (%) at about a third the size, muted.
- **Title** (200, clamp(3.5rem, 7vw, 6rem), 0.9, uppercase): page titles (Send a print, Prints, Setup).
- **Step numeral** (200, 64px, 0.8, muted): the setup steps' numbers.
- **Heading** (Inter 600, 15–17px): panel and step headings, sentence case.
- **Body** (Inter 400, 15px, 1.5): prose, max about 60ch.
- **Label** (Inter 500, 12–13px, muted): fact labels, units, captions.
- **Wordmark** (Inter 500, 13px, tracked 0.32em, uppercase): "HOLDFAST" only.

### Named Rules
**The 48px Floor Rule.** The display face is used at 48px and up only. Below that, it's Inter.

**The No Eyebrows Rule.** Labels are sentence case. No small uppercase kicker lines above headings.

## Layout

A centred column, max 1320px, side gutter `clamp(16px, 3vw, 32px)`. The Now view is a two-column stage on desktop (readout 5fr, slab 7fr) that stacks under 860px with the slab first. Panels sit in a hairline grid: settings on the left, temperature and peel stacked on the right. The panels are two independent columns balanced by length (recipe and peel left, temperature and printer options right; the peel chart grows to even them). Under them, full-width bands split into hairline columns: Health at a glance (four numbers, "See all") and Connections (printer, agents). The Health page holds the full picture as three ledgers (parts and wear, storage and software, camera and network), then Maintenance: one countdown column per job (a big thin number of days left, a 7px bar of the interval used, amber once due, a quiet Mark done today button) and the after-every-print steps lined up under them. Columns stack under 860px; on phones temperature comes first. Single-task pages (Send, Setup) keep a reading column of about 760px.

## Elevation & Depth

Flat paper. The slab is the only raised object, with a long soft shadow (`0 30px 60px -30px rgb(0 0 0 / 0.45), 0 10px 20px -12px rgb(0 0 0 / 0.25)`). Overlays on the slab (view switch, Light chip) use a translucent blur; with reduced transparency they turn solid #2a2b2e. The sticky header blurs the page behind it.

### Named Rules
**The One Raised Thing Rule.** Only the slab casts a shadow. Panels, notices and lists stay flat and use hairlines.

## Shapes

Slab corners 20px, controls 10px, bar ends 4px; the four gauges use a 7px bar. Pills (999px) only for the view switch on the slab. Status marks are 10px squares (options ledger, phase), never circles, except the connection and live dots.

## Components

### Buttons
- **Shape:** 10px corners, 44px minimum height.
- **Primary:** ink fill, paper text, 10px 16px.
- **Quiet:** transparent with a line border; border turns ink on hover.
- **Hold to start:** fills violet left to right over 1.1s; releasing early cancels.
- **Pressed:** scale 0.97. Disabled: 38% opacity.

### Slab
The one dark object: 4:3, 20px corners. Holds the 3D printer, the live camera, the end photo and the time-lapse. A caption sits top-left on a dark fade; the view switch and Light chip sit along the bottom.

### Ledgers
Options and settings are ledgers: a 10px square mark, the name, On/Off, a plain description. Amber where a value differs from the safe profile. Print settings are a bottom-vs-normal recipe table.

### Inputs / Fields
- **Style:** line border, paper background, 10px corners, 44px tall, 16–18px text (no zoom on iPhone).
- **Focus:** ink border plus a 2px ink outline.
- **Error:** red text under the field, in plain words saying what to do next.

### Navigation
Sticky blurred header: wordmark, printer name and connection dot, then Pause on the right. The menu button (three lines that turn into a cross) sits left of the wordmark, borderless, with its lines on the page edge. The menu is a short list under it: Home, Send, Prints, Health, Connections, each with a 22px line icon (1.6 stroke, round caps) and a one-line description; the current page sits on Soft. Escape, a tap outside or a choice closes it. Pause is never inside the menu.

### Setup steps
A numbered ledger: a thin display numeral in a 64px column, then a heading, plain instructions and a muted aside, separated by hairlines. A good check shows as a green left rule, not a card.

## Do's and Don'ts

### Do:
- **Do** keep Pause visible and working whenever something is printing.
- **Do** say what the printer can't know ("Finished isn't the same as held").
- **Do** use °F and plain words; say "alcohol", not abbreviations.
- **Do** respect reduced motion; the layer flash and the live dot stop.

### Don't:
- **Don't** use pill bubbles or tag clouds for settings or options.
- **Don't** show "Finished" in green or call it success.
- **Don't** use cards with shadows for panels.
- **Don't** show any maker logo; the printer name is plain text.
