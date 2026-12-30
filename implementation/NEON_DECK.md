# The Neon Deck page (`web/index.html`)

The main view of the emulator (since 2026-12-30): the server's `/` and the published site
open it. It draws the shell on a p5.js canvas with the Neon Deck framework (movable
panels, themes, popups, a data feed). The former page is the classic view,
`web/classic.html`: the CLASSIC button of the MACHINE panel opens it (after a
confirmation, with the same URL options), and its deck button, next to the layout
buttons, comes back. Both pages use the same machine, libraries and browser storage.

Origin: the deck page of pce_MAC (`web/index.html`, `web/js/deck/`), itself ported from
A8E's deck page (`jsA8E/index.html`, its guide `implementation/neon_deck.md`). Ported here
on 2026-12-18 and changed for the Atari ST. Attribution of p5.js and Neon Deck:
`NOTICE.md`.

Open it at `http://127.0.0.1:8080/` (the server sends `/` to `web/index.html`; use
`web/index.html?crt=0` for options: `?crt=0` turns the CRT filter off).

## Files

| File | What it does |
|---|---|
| `web/index.html` | The page: styles of the screen host, the script order. |
| `web/vendor/p5/p5.js` | p5.js v1.4.1 (from `neon-deck-starter/vendor/`, commit `5360274`). |
| `web/vendor/neon-deck/neon-deck.js` | The Neon Deck bundle (`neon-deck-starter/dist/`, commit `fb83a44`: the commit above plus the panel header style of 2026-12-19 and the popup that stays in view of 2026-12-20, see `NOTES.md`). Since 2026-12-30 it is built from commit `4795963` and has the layout that follows the window (`fitPanels`, `fitLayout()`). Do not edit: it is generated there. |
| `web/js/deck/deck_conf.js` | `DeckAppConfig`: the page key `pce_st_deck` (Neon Deck keeps the layout in `localStorage.neonDeckState` under it) and `panelHeaderStyle: "tab"` (panel headers are tabs, not full-width strips). |
| `web/js/deck/deck_logic.js` | Pure logic (Node and page): clip path, screen fit (4:3), presets, panel under a point, panel order, key rectangles, modifiers, the joystick direction, the TOS system variables and header, rates. |
| `web/js/deck/deck_machine.js` | `PCE_STDeckMachine`: the bridge to the machine (screen, keyboard, mouse, joystick, ROM, memory and monitor, floppies, floppy library, snapshots, drops). |
| `web/js/deck/deck_harddisks.js` | `PCE_STDeckHardDisks`: ACSI C: and D:, create (FAT16), add, mount (with the restart), save-back. |
| `web/js/deck/deck_remote.js` | `PCE_STDeckRemote`: remote sync (WebDAV) settings and actions. |
| `web/js/deck/deck_telemetry.js` | `PCE_STDeckTelemetry`: speed, frames, the 200 Hz timer, memory, from the counters, the system variables and the TOS header. |
| `web/js/deck/deck_widgets.js` | `PCE_STDeckWidgets`: buttons, lists, the password field, the ST keyboard, the joystick. |
| `web/js/deck/deck_panels.js` | The panels and `DeckAppMainLoop.configure`. Exposes `PCE_STDeckPanels` for the tests. |

## How it works

- **ROM.** As on `classic.html`: the saved ROM choice, else EmuTOS
  (`roms/emutos/etos192us.img`). A user ROM must be 192K; it goes into the ROM library.
  REMOVE goes back to EmuTOS.
- **Screen.** The emulator screen is the same DOM canvas as on `classic.html` (`#screen`,
  an OffscreenCanvas in the worker), placed over the p5 canvas in the SCREEN panel with a
  4:3 picture. The render size follows the video size of the machine (640x400 mono,
  320x200 or 640x200 color). Panels drawn above the screen are cut out of it with an
  even-odd `clip-path`. The screen is hidden while a Neon Deck popup is open. The footer
  has the LEDs of A:, B:, C:, D: and the mouse, the status line and, at the bottom right,
  the function keys F1-F10 (as the function-key bar of `classic.html`: a key is held while
  the mouse button is down, and the screen keeps the keyboard focus). The SCREEN panel is
  at least 520 px wide, so that the keys fit next to the LEDs.
- **Keyboard.** Key events on the focused screen go to the ST (`onKeyDown(code)`) when
  `PCE_STKeymap` knows the code. A focused deck text field does not get them. Leaving
  the window lets go of the physical keys only, not of keys held on the deck keyboard.
  The deck keyboard has the 6 rows of `PCE_STKeyboard`; Shift, Control and Alternate are
  one-shot modifiers (two quick taps lock them); Caps Lock is an ordinary key.
- **Joystick (port 1).** The JOYSTICK panel has a stick area and a FIRE button. Joystick
  mode follows the panel or the keyboard joystick (KEY JOY in MACHINE: the arrow keys
  and Left Ctrl, remembered in `pce_st_key_joystick`). A physical gamepad switches
  joystick mode on, as on `classic.html`. Hiding the panel lets go of the stick.
- **Mouse.** A click on the running screen captures the pointer (Pointer Lock). Two
  buttons. Touch moves the pointer as a trackpad; a long press (500 ms) is a right click.
- **The ST's rules are copied from the main page**, not shared, so that `classic.html`
  stays unchanged: guest writes to a floppy are saved back to the library 1.5 s after the
  last write (`.msa` becomes `.st`), a hard-disk change on a running machine waits for a
  restart (the deck offers it), D: needs C:, snapshots are refused while a hard disk is
  mounted.
- **Shared settings.** `pce_st_crt_enabled`, `pce_st_ram_kb`, `pce_st_monitor`,
  `pce_st_rom_choice`, `pce_st_key_joystick`, the floppy, ROM and hard-disk libraries,
  the snapshot slot (`pce_st_snapshots`) and the remote settings
  (`pce_st.remoteWorkspace.v1`) are the same as on `classic.html`. The deck's own key:
  `pce_st_deck_layout_preset`.
- **Presets.** EMULATION (screen, machine, media, telemetry), WORK (adds the floppy
  library, the data feed and snapshots), STORAGE (floppy library, hard disks, remote
  sync). The PANELS panel switches them and opens single panels (also KEYBOARD and
  JOYSTICK).
- **The preset follows the window.** The configuration gives Neon Deck `fitPanels(view)`:
  `deck_logic.defaultPanels` of the preset in use for `view.width` x `view.height`.
  Neon Deck calls it at start and on each new window size (fullscreen on and off, a
  maximized or resized window), so the panels fill the window. A refit changes only the
  rectangles: a panel opened or closed from PANELS stays so. `applyLayoutPreset(name)`
  calls Neon Deck's `fitLayout()`. When the user drags or resizes a panel, the layout
  stops following the window (`NeonDeck.isLayoutFitted()` is false) until a preset is
  chosen again. A layout saved before 2026-12-30 (no `layoutFitted`) is kept as it is.
- **Layout.** Three columns. The left one: the Neon Deck tools, PANELS, SNAPSHOTS. The
  middle one: the screen and the low row under it. The side one: MACHINE, MEDIA and one
  panel under them (data feed, telemetry, remote sync, joystick). The panels of a column do not
  overlap and stay inside the canvas, also the panels that a preset hides (PANELS opens
  them in their preset rectangles). MEDIA gets shorter, to its minimum, to give TELEMETRY
  its 340 px. The canvas is never smaller than `deck_logic.MIN_CANVAS` (1140 x 850), the size
  that holds every panel of every preset at its minimum size. In a smaller window the
  page scrolls: `index.html` has no `overflow: hidden`, and the canvas margins are 44 px
  (as in the layout), so a vertical scroll bar does not cause a horizontal one. The
  screen follows the window height, so it stays in view; in EMULATION the low-row panels
  open over the bottom of the screen.
- **Panel order.** A panel opened from its launcher is moved to the end of the drawing
  and click lists (`deck_logic.moveToEnd`), so it is on top. The order is not saved.
- **Drops.** On the screen: a 192K file is loaded as a ROM; another file goes into the
  first empty drive, else A:. On the floppy library: added to the open folder. On the
  hard disks: added as a hard-disk image. Other panels ignore drops.
- **Telemetry.** Every 250 ms at most: `getCounters()` (frames and the CPU clock, 8 MHz)
  and `readMemory(0x400, 0x100)`. The TOS system variables: phystop `$42E`, membot
  `$432`, memtop `$436`, sshiftmd `$44C`, `_v_bas_ad` `$44E`, `_vblclock` `$462`,
  `_hz_200` `$4BA`, `_drvbits` `$4C2`, `_sysbase` `$4F2`. The values are shown only
  when they are consistent (phystop is the RAM size, membot < memtop <= phystop, the
  screen in RAM). When sysbase changes, the deck reads the TOS header there: the
  version, the build date and PAL/NTSC.
- **sshiftmd is a word in Atari's TOS and a byte in EmuTOS.** EmuTOS writes the mode
  into the byte at `$44C` (the word reads `$0200` in high resolution). The deck reads
  the OR of the two bytes, which gives the mode in both layouts.

## Tests

- `tests/library/deck_logic.test.js` (35 tests): the pure logic in Node.
- `tests/browser/deck.test.js` (23 tests): the page in headless Chrome, with EmuTOS.
  The telemetry test reaches the EmuTOS desktop with turbo.

## Not ported, on purpose

- The hard-disk server copies (the main page's "server" actions for hard disks).
- Building a floppy from loose files or a folder, and adding files to a library floppy
  (the main page has them).

## Open items and not verified

- **Legal review:** p5.js v1.4.1 is LGPL-2.1 (its bundle also has MIT parts);
  `neon-deck-starter` has no license file. Decide before a release. `make-dist.sh` copies
  all of `web/`, so the deck and both vendored files go to the published site.
- **Dependencies:** the project has no external dependencies; p5.js and Neon Deck are
  vendored files (no `npm install`), as Font Awesome is.
- Not verified: real touch devices (the long press), Firefox and Safari, a HiDPI
  screen, a real WebDAV server from the deck, a physical gamepad on the deck, the deck's
  mobile layout, the CRT filter on a real GPU, color resolutions on the deck (the tests
  use mono).
