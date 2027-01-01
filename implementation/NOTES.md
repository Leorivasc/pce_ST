# pce_ST — Implementation notes

Read before planning; update after every improvement. The project's context and
requirements are in `../requirements.md`.

**Project language: English.** Documentation, UI text (menus, buttons, labels),
on-screen and error messages, code comments and test names are all in English.
Conversations about the project may be in any language, but what goes into the
repository is English. (Decision of 2026-11-15; see "Decisions made".)

## Status

- Phase 0 (audit and build): **done** (2026-11-15).
- Phase 1 (core as a library, tested in Node): **done** (2026-11-15).
- Phase 2, step 1 (minimal skeleton in the browser): **done** (2026-11-15).
- Phase 2, **step 2** (jsA8E's shell with `PCE_STApp`): **done for the shell's
  frame and the emulation controls** (2026-11-15): the page has jsA8E's look
  (toolbar, themes, CRT screen, mobile tools), the machine runs behind
  `PCE_STApp`/`PCE_STAppProxy`, and keyboard, mouse (capture and touch
  trackpad), audio, floppy and ROM loading and snapshots (API) work, tested in
  real Chrome.
- Phase 2, step 2b: **on-screen Atari ST keyboard and joystick** (2026-11-15), also
  tested in real Chrome. **Deliberately left for later** (they need the library or
  are separate features): layout schemes with side panels, disk library and its UI
  (step 3), HostFS, snapshot UI, persistent ROM library, remote sync, the
  automation API/MCP (step 4), physical gamepad, assembler and debugger UI.
- ACSI hard disks (branch `harddrive`): core, APIs, library, panel and WebDAV by hand: **done**
  (findings 34-37).
- Phase 2, step 3 (media and library): **done** (3a-3d: library core, panel and Work layout, ROM library, workspace, guest changes saved, FAT12 contents view, MSA; see `LIBRARY.md`).

## How to build and test the core

Requirements: `emsdk` in `~/emsdk` (or `EMSDK_DIR`), Node, Python 3, make.
PCE's source is in the repository (`third_party/pce/`, see "PCE inside the
repository" below); `PCE_SRC` builds against another tree.

```bash
scripts/build-core.sh                              # 30 s - 2 min -> build/out/
node tests/core/core.test.js                       # 38 tests, ~1.5 min
for t in library_archive library_package disk_library disk_library_add_files st_image st_image_write snapshot_codec gamepad remote_workspace remote_library remote_library_metadata remote_library_tombstones remote_library_prg_blobs remote_library_safety stx_library stx_convert hd_image hd_library hd_remote build_script deck_logic; do node tests/library/$t.test.js || break; done   # 21 files, ~10 s
node tests/automation/headless.test.js             # 19 tests, ~2 min
node tests/automation/mcp.test.js                  # MCP server over stdio, a few seconds
node tests/browser/browser.test.js                 # 56 tests in real Chrome, ~2 min
node tests/browser/deck.test.js                    # the Neon Deck page: 22 tests, ~30 s
node scripts/serve.js [port]                       # the page at http://127.0.0.1:8080/
node tests/core/core.test.js --only=floppy         # a single test
node tests/core/core.test.js /other/rom.img        # with another ROM
```

Times measured on 2026-11-19 under WSL (4 cores, 3 GB): build 84-117 s (on a Windows
drive), core 30 s, library 7 s, automation 46 s, MCP 3 s, browser 69 s. The first
measurements on the original Linux machine were 30 s for the build and ~5 min for
the browser suite (with fewer tests); timings vary a lot with the machine.

- Output: `build/out/pce_st_core.js` (`MODULARIZE` module, factory
  `PCE_STCoreFactory`) and `pce_st_core.wasm` (~360 KB). The JS loads the `.wasm`
  by name. `build/` is in `.gitignore`.
- The script copies `third_party/pce/` (working tree, so uncommitted patches are
  built) to `<work>/pce-src` and compiles the copy; it never writes into
  `third_party/pce/`. `<work>` is `build/`, except on WSL with the project on a
  Windows drive, where it is `~/.cache/pce_st_build/...` (finding 38); the core is
  copied into `build/out/` only when the build succeeds. Until 2026-11-19 the project's own code was all in `core/`
  and PCE was not patched; patches are now allowed (see below).
- Tested versions: Emscripten **7.0.0**, PCE `b2e4b44`, EmuTOS 1.4; on Ubuntu
  24.04 with Node 18.19.1 and Python 3.12, and (2026-11-19) on Windows 11 with
  WSL (Ubuntu 26.04, Node 22.22, Python 3, Google Chrome from its `.deb`; see
  `README.md`, "On Windows").
- **Default ROM included**: `roms/emutos/etos192us.img` (EmuTOS 1.4, 192 KB, US,
  GPL) with its license, authors, SHA-256 and source link in
  `roms/emutos/README.md`. Atari TOS ROMs are not included (copyrighted); if the
  user wants to use them, the user supplies them.
- Each module instance has its own memory: the tests create several in the same
  process.

## Core architecture (phase 1)

`core/st_glue.c` **replaces PCE's `src/arch/atarist/main.c`** (which is not
linked). The rest of PCE's objects (68000 CPU, chipset, drivers) are linked as
they are, without SDL (`--without-sdl`) and without a main loop (`--no-entry`).
The script gets the object list from PCE's own Makefile (`PCE_ATARIST_OBJ` and
`PCE_ATARIST_OBJ_EXT`). The exported functions are all `pce_st_*` and are
detected automatically from `core/st_glue.c`.

| Area | How it is solved |
|---|---|
| Video | PCE's `null` terminal: it already maintains `trm->buf` (RGB, 3 bytes per pixel), `w` and `h`. JS reads that buffer directly (`pce_st_video_buf/width/height`). The size changes by itself (640×400 mono, 320×200 color). |
| Audio | `st_psg_get_driver()->write` is replaced by our own queue. See finding 6. |
| Input | `trm_set_key(event, pce_key_t)` and `trm_set_mouse(dx, dy, buttons)`; `pce_st_key_from_name("a")` converts names to codes. Event 1 = press, 2 = release. Buttons: bit 0 left, bit 1 right, bit 2 middle. |
| Media | JS writes the image into Emscripten's FS and sends `disk.eject <n>` + `disk.insert <path>` (`pce_st_msg`). `pce_st_disk_flush(n)` saves the image **without ejecting**. |
| Loop | `pce_st_step_frame()` (until a video frame is complete) and `pce_st_step_cycles(n)` (multiples of 16; 8 000 000 per second). The worker decides the pace. |
| State | `pce_st_peek8/poke8`, `pce_st_reg("pc")`, `pce_st_state_hash()` (FNV-1a of RAM, registers, clock and video). |
| Time | `pce_st_set_time(seconds)` fixes the RTC/IKBD time; from then on it advances only with emulated time and `localtime` returns UTC. It is linked with `--wrap=time --wrap=localtime`. A negative value uses the real time. |

## Findings

### Build (phase 0)

1. **`EMSCRIPTEN` is no longer defined**; only `__EMSCRIPTEN__`. PCE's
   `sysdep.c` uses `#ifdef EMSCRIPTEN` (no sleeping, no real-time sync), which
   is why the script passes `-DEMSCRIPTEN`. Without it, PCE's `main()` starts the
   **interactive monitor** and waits on stdin (no longer applicable: its `main`
   is not used).
2. The `pcejs_build*` scripts do not work with Emscripten 7: obsolete flags
   (`ASM_JS`, `TOTAL_MEMORY`, `--source-map-base`, `MEM_INIT_METHOD`).
   `libjs/library_sdl.js` does not compile ("Internal compiler error JS
   compiler").
3. Emscripten's built-in SDL1 does not cover PCE: `SDL_EventState` is missing and
   the video comes out blank (`SDL_CreateRGBSurfaceFrom` with 24 bits is only
   implemented for 32). **That is why SDL was removed entirely** (see above).
4. With Emscripten 7.0.0 the 1.38.48 SDK from PCE.js's README is not needed;
   `./configure` works with Node 18. PCE's scripts call `python`: the script
   creates `build/bin/python -> python3`.

### Core (phase 1)

5. **EmuTOS boot is long**: the complete desktop appears at ~18 emulated seconds
   in both monochrome (frame ~1270, 71 Hz) and color (frame ~1070, 60 Hz),
   because of the floppy time-outs. During that time you see the message
   "EmuTOS Version 1.4", then a blank screen and finally the hourglass. With the
   emulated CPU about 8 times faster than real time, boot takes ~2.3 s of wall
   clock (a boot turbo is possible).
6. **PCE's PSG silences itself** (`silence_cnt == 0`) and delivers blocks of 512
   samples, so its stream has gaps. The glue pads with zeros up to
   `cycles × rate / 8 MHz` at the end of every step, so `audio_total` always
   follows emulated time (test: ±1 sample). Samples are signed `int16`, mono, at
   `psg.sample_rate` (48000).
7. **Non-deterministic by default**: `rp5c15.c` and `ikbd.c` read the host's
   `time()` and `localtime()`. Solved with the fixed time above. `rand()` is used
   in `wd179x.c` and `blkpsi.c` but PCE never calls `pce_srand`, so it is
   deterministic.
8. **Floppies are saved only on eject or reset** (PCE decodes the image into
   tracks in memory and `st_fdc_save` writes it to the file). That is why
   `pce_st_disk_flush` exists. `disk.commit` alone is not enough.
9. **GEM selects when the mouse button is released**, not when pressed. In tests
   you have to wait ~30 frames after releasing.
10. Writing to an emulated floppy is slow (a new folder takes ~1200 frames to
    finish).

### Joystick (step 2b)

25. **PCE has no joystick input of its own**: it emulates one with the numeric
    keypad (`kbd->keypad_joy`, switched by a "magic" `KP_5` event). The glue sets
    that mode directly (`pce_st_set_keypad_joystick`) so it is deterministic and
    can be tested (`pce_st_joystick_state` reads the IKBD's state). While the mode
    is on the keypad no longer types digits, hence the on-screen joystick turns it
    on only while it is shown, and `PCE_STApp.joystick()` ignores presses when it
    is off.
26. The IKBD's joystick 1 is the standard port; port 0 shares the mouse port.
    The on-screen joystick uses port 1. A physical gamepad is not wired up yet.

### Snapshots: hypothesis confirmed

Dumping the **whole WASM linear memory** (`Module.HEAPU8`, 17 MB, 240 KB with
deflate level 1, ~42 ms) and restoring it into another instance reproduces the
exact state: same hash and same subsequent execution ("snapshot" test). There is
no need to serialize PCE's devices one by one. Conditions:

- The target instance must have been **initialized with the same configuration**
  (same memory layout); the `HEAPU8` size must match.
- What lives in JS's file system (mounted floppy images) **is not in WASM
  memory**: those files must be recreated at the same paths before restoring.
  The track image is in memory.
- If memory has grown (`ALLOW_MEMORY_GROWTH`) the size must be equalized before
  copying; a case with growth has not been tested yet.

## Browser

The page, the `PCE_STApp` API, the run loop, rendering, input and the UI are
documented in `WEB.md`. The code is in `web/`; `core/st_config.js` generates the
core's configuration text and is shared by Node and the worker; `scripts/serve.js`
is a static server without dependencies.

### Step 1 findings

11. **PSG audio is unsigned with zero at `0x8000`**
    (`psg_add_sample`: `smp = 0x8000 + voltab/4`). The glue does
    `(int16_t)(s ^ 0x8000)`. Reading it as `int16` gave `-32768` in silence and,
    together with the zero padding, full-scale clicks. It was detected because the
    worklet measured a peak of 1.0 during boot. Now rest is exactly 0 and the tone
    is centered (mean ≈ 0, ±7000).
12. **`locateFile`**: with `importScripts` the `.wasm` is looked up next to the
    worker, not next to the core's JS; the worker redirects it to
    `../build/out/`.
13. **PCE does not name two keys properly**: `i` is called `"I"` and the right
    Shift has no name. `pce_st_key_from_name` resolves them. On the ST keyboard,
    Help is `End` and Undo is `PageDown` (fixed by PCE); there is no Page Up.
14. **Performance in real Chrome**: 71.1 fps, 0.999× real time, no audio
    underruns. In turbo, ~6× (≈425 fps).
15. **Pointer Lock works in headless Chrome** with DevTools events and delivers
    `movementX/Y`, so the mouse is tested end to end.
16. **Test trap**: a freshly created video buffer is all black, and "many dark
    pixels" mistakes it for the desktop (which is dotted, ~48 % dark). The
    desktop detection bounds that percentage.
17. `tests/browser/cdp.js` is a minimal client for the DevTools protocol
    (hand-written WebSocket, no dependencies) that launches Chrome, evaluates JS
    and sends input.
18. **Mounting a floppy: eject before writing the file.** On eject, PCE saves the
    previous floppy to the file if the guest modified it; if the new image had
    already been written at that path, it was overwritten with the old one and the
    mounted floppy was a mix. Fixed in the harness and in the worker (order:
    `disk.eject` → write → `disk.insert`); a test covers it.

### Step 2 findings

19. **Painting must be decoupled from emulation.** With the CRT filter on and
    software WebGL (headless Chrome has no GPU), a CRT-filtered frame costs more
    than emulating it: turbo was no faster than real time (0.9×; 4.7× with the
    filter off). In turbo the picture is now refreshed at most every 100 ms (1.5×
    with the filter on, 6× off). A real GPU should not need this, but it was not
    possible to measure here.
20. **A test that cannot fail is worse than no test.** `writeMemory` only accepted
    a `Uint8Array`; the tests passed arrays, the call failed silently, and the
    "mute" test passed because the tone was never generated. The API now accepts
    arrays, and the mute test also proves the tone is heard when audio is back on.
21. **Test isolation in Chrome**: preferences persist in `localStorage` between
    pages of the same origin (a test that selected the color monitor changed every
    later test), so the test client clears it on close; stray Chrome helper
    processes survived a killed run, so Chrome now runs in its own process group
    and is killed as a group; calls pending when Chrome exits are rejected instead
    of hanging forever. Pages in tests open with `?crt=0`. Assertions on UI state
    that follows a browser event (for example the mouse button after Pointer Lock)
    wait for it instead of reading it at once: the lock is set a moment before the
    `pointerlockchange` event fires, and under load that gap showed up as a flaky
    test.
22. **No network at run time**: jsA8E's page loaded Font Awesome and two Google
    fonts from CDNs; they are vendored in `web/vendor/` (licenses in
    `NOTICE.md`), in line with the "no external dependencies" rule.
23. **Commands sent while the machine is being created are lost** unless queued:
    the worker holds every message until `PCE_STApp.create()` has finished.
24. The CRT shader includes a composite-video color-bleeding stage. **Decision
    (user, 2026-11-15): keep it**, since the STFM had a TV (composite) output; the
    shader is unchanged.

## Copied from jsA8E (origin commit `30fb949`)

Recorded for deliverable 4 of `requirements.md` §11. Everything was renamed to
`PCE_ST` (globals, storage keys, text); no reference to jsA8E/A8E remains in the
code. Attribution is kept in `NOTICE.md`.

| Taken | Where | How |
|---|---|---|
| Page structure and look | `web/index.html` | Toolbar (primary and secondary rows), brand/help tooltip, screen panel, input panel row, mobile action bar and tools sheet, ROM notice. Rewritten with the ST's controls; English text. |
| Joystick | `web/index.html` (CX40 markup), `web/style.css`, `web/js/app/joystick.js` | The CX40 markup and styles are copied; the stick logic (drag, dead zone, fire) is a port that reports a state object instead of key events. |
| On-screen keyboard | `web/js/app/keyboard.js`, `web/style.css` (end) | New: the Atari 8-bit keyboard does not carry over. Only the idea (buttons carrying key codes, sticky modifiers) is shared. |
| Styles | `web/style.css` | Copied unchanged, except: the two Google Fonts imports now point to local fonts, and a few rules were added at the end (status line, touch). Unused selectors of the removed panels remain for now. |
| LED sprite | `web/assets/leds.png` | Copied. |
| CRT shaders | `web/js/render/shaders/vert.glsl`, `crt.frag.glsl` | Copied unchanged. `decode.frag.glsl` is new (RGB source instead of a palette lookup). |
| Renderer | `web/js/render/gl.js` | Adapted from jsA8E's two-pass renderer: RGB texture source, variable size, no palette or VBXE planes. |
| UI logic | `web/js/app/ui.js` | Rewritten around the pieces that carry over: theme preference, screen sizing and fullscreen, run/pause request handling, secondary controls, mobile tools, toggle buttons. |
| Worker/proxy design | `web/emulator_worker.js`, `web/js/core/app_proxy.js` | Same shape (worker + proxy mirror + request/response with timeouts), new and much smaller code. |
| Audio worklet | `web/js/audio/worklet.js` | Own code (a sample queue), same role. |

**Left out for now** (not needed at this step, or tied to the 8-bit Atari): the
on-screen Atari 8-bit keyboard (replaced by the ST's), console keys, layout schemes and side
panels, the disk library and its UI, HostFS, the assembler, the printer, the
snapshot UI, the persistent ROM library, remote sync, the automation API and MCP
server, the physical gamepad support, the 6502 debugger and everything in `js/core` that emulates
the 8-bit machine (CPU, ANTIC, GTIA, POKEY, SIO, VBXE, ...). Library, ROM
persistence and snapshots arrive in steps 3 and 4.

## What was verified and what was not

This section records the first verification round (16 core tests, 38 browser tests); today
the suites have 32 core tests, 17 library files, 19 automation tests, the MCP test and 51
browser tests, and later findings list what each change verified.

Verified in Node (16 tests): EmuTOS boot to the desktop in mono (640×400) and in
color (320×200); determinism between instances; equivalence of stepping by cycles
or by frames; audio at emulated-time pace; the PSG produces the programmed tone
(279 Hz measured); mouse (motion and click); keyboard; mounting a `.st` created
in JS, with TOS reading its directory; guest write recovered with
`pce_st_disk_flush`; snapshot by memory dump; PCE messages.

In the browser (real Chrome, 38 tests): self-start in real time (71 fps, 1.0×), the
English UI, pause/resume, turbo, the real keyboard, end-to-end audio (silence,
tone, back to silence), muting, the WebGL2 CRT filter and its button, the
monitor and memory selectors (checked against TOS's `phystop`), floppy and ROM
file selectors (including rejecting a wrong-size ROM), theme persistence,
snapshots, Pointer Lock capture and mouse motion, the on-screen keyboard and
joystick, touch trackpad, the mobile tools and input bar and the ROM notice.

Not verified: **Firefox and Safari**, real touch devices (only emulated touch),
the CRT filter's speed on a real GPU, tap and long-press clicks (only dragging
is tested), ACSI hard disks (core tested since finding 34), the `.dim` format, medium
resolution (640×200), audio drift in long sessions, memory growth in snapshots,
STE. (The joystick and `.msa` were verified later: finding 25 and `LIBRARY.md`.)

## Repository layout

See `README.md` ("Repository layout") for the tree. Summary of what each part
does and where its reference is:

| Part | Reference |
|---|---|
| `core/` (C glue and configuration) | `CORE_API.md` |
| `web/` (page, worker, audio, keyboard, library) | `WEB.md`, `LIBRARY.md` |
| `automation/` (headless API and MCP server) | `../AUTOMATION.md` |
| `third_party/pce/` (PCE's source, git subtree) | "PCE inside the repository" above |
| `scripts/` (`build-core.sh`, `make-dist.sh`, `serve.js`) | `README.md` (getting started), `../DEPLOY.md` |
| `.github/workflows/publish-web.yml` (GitHub Pages) | `../DEPLOY.md` section 5 |
| `tests/` (`core/`, `library/`, `automation/`, `browser/`) | `README.md` (tests), `WEB.md` |
| `roms/emutos/` | `roms/emutos/README.md` |
| Analysis of jsA8E's shell | `jsA8E_integration.md` |
| Library plan (step 3) | `LIBRARY.md` |
| Goal, scope and risks | `../requirements.md` |

## First-session deliverables (`requirements.md` §11)

| # | Deliverable | Status |
|---|---|---|
| 1 | WASM/JS decision and reproducible build | **Done**: WASM, Emscripten 7.0.0 pinned, `scripts/build-core.sh`. |
| 2 | Minimal ST prototype with EmuTOS in a page (video, audio, keyboard, mouse) | **Done** and tested in real Chrome (`web/`). |
| 3 | Project notes and directory structure | **Done** (this file and `README.md`). |
| 4 | List of what was copied from jsA8E with its origin commit, and what was discarded | **Done for step 2**: see "Copied from jsA8E" above (updated as more is copied) and `NOTICE.md`. |
| 5 | GPL v2 and copyright notices for Hampa Hug and James Friend | **Done**: `COPYING` and `NOTICE.md`. |

## Decisions made (2026-11-15)

- **Official language: English.** Everything that goes into the repository is in
  English: documentation, UI text (menus, buttons, labels), on-screen and error
  messages, code comments, test names and commit messages. This applies to code
  copied from jsA8E as well (its UI and docs are already English; anything in
  another language must be translated when it is copied).
- **CRT filter** (2026-11-15): keep jsA8E's shader unchanged, including its
  composite-video color bleeding, because the STFM had a TV output.
- **Order of work** (2026-11-15): the on-screen keyboard first (Atari ST styled), with
  the joystick from jsA8E (CX40); then the library (step 3).
- **Independence from jsA8E**: the project is independent and will diverge.
  What is useful is brought in (copied) from `../A8E/jsA8E` and the origin commit
  (`30fb949`) is recorded; no later synchronization is maintained. It replaces the
  "copy or share" question in `jsA8E_integration.md` §7.
- **Prefix**: `PCE_ST` (e.g. `window.PCE_STApp`, `window.PCE_STAutomation`,
  database `pce_st_disk_library`). **No reference to jsA8E/A8E may remain** in
  the copied code (global names, `localStorage`/IndexedDB keys, UI text,
  comments, paths).
- **Loop**: the worker runs the loop with exact cycles (`st_step_frame()`), not
  PCE's real-time loop.
- **Mouse**: relative with pointer capture (Pointer Lock) by default; PCE's IKBD
  receives `set_mouse(dx, dy, buttons)`. A capture button in the toolbar, release
  with Esc or on focus loss, speed multiplier (`mouse_mul_*`/`mouse_div_*` of
  PCE's terminal). On touch: trackpad mode (drag = deltas, tap = left click, long
  press = right click). No "follow the host cursor" mode in the first version: it
  would require guessing the guest cursor's position (TOS/GEM-specific). The
  IKBD's absolute mode is only enabled by the guest software.

## Finding 27: swapping floppies (2026-11-15)

Replacing or exchanging disks kept showing the old disk's files in TOS. Cause: TOS detects a
change from the write-protect line, which PCE holds up for only 100 ms after an eject and then
restores to the old disk's value; eject+insert back to back (or even seconds apart) was
invisible to it. Fix: `pce_st_disk_hold_empty` in the glue, plus a 0.5 s emulated-time gap
between eject and insert in `PCE_STApp` and the automation API (details in `CORE_API.md`).
Regression tests: headless desktop screenshots compared pixel by pixel with a machine that only
ever had the second disk, and a check that A: and B: each show their own disk in any mount order.
Note: an early version of the fix skipped the eject on a first mount and inserted B:'s image
into A: (`disk.insert` goes to the drive of the last eject); the test for both drives covers it.

## Finding 28: saving a floppy during a transfer (2026-11-16)

Copying B: to A: failed with "Data on the disk in drive A: may be damaged" and the drive stayed
unusable. Cause: `pce_st_disk_flush` (called by the library as soon as the guest changes a
floppy) goes through `st_fdc_save`, which calls `wd179x_flush`; that clears the drive's track
buffer, throwing away the state of a command TOS is in the middle of. Fix: the glue returns 2
while the WD1772 is busy and `PCE_STApp`/the automation run a little emulated time and retry
(interface version 3). Regression test: a copy with both drives saved every 5 frames (it fails
without the busy check).

## Finding 29: drive LEDs (2026-11-16)

The library panel already blinked a LED on `app.onDiskActivity`, but the app never produced
those events. `pce_st_disk_activity` (interface version 4) samples the WD1772 every 16 cycles
(busy + command type + selected drive, only for a drive holding a disk); `PCE_STApp` emits the
events from the run loop and from `stepFrames`. Browser test: the guest-write test checks for
`0read` and `0write` events.

**Correction (2026-11-16): the panel's LEDs never lit.** `ui.js` handed the library panel an `app`
object without `onDiskActivity`, so the panel never received the events (the browser test only
checked them on the proxy). It is wired now. A second fault hid behind it: every event called the
panel's full `render()` (events arrive on every tick while a game loads), which rebuilt the LED and
restarted its blink animation, so it would have stayed on the first (dim) frame. Now an event updates
only that LED in place and the blink repeats until 900 ms after the last event. Browser test: "the drive
LED stays lit while the floppy is being read" (fails without the wiring and without the in-place update).

## Finding 30: chained ROM switches are not serialized (2026-11-16, open, low priority)

Found while investigating one intermittent failure of the browser test "a loaded ROM is kept in
the ROM library and chosen again after a reload" (timed out waiting for "ROM removed"; it passed
when rerun alone and in 5 further full runs of the suite, so 1 failure in 7 runs).

- `switchRom` (`web/js/app/ui.js`) sets the ROM label **first** and then runs `loadRom`,
  `powerCycle` and `start`; `chooseRom` refreshes the selector only when all of that is done.
  Each switch is an independent async call, so two switches in a row overlap. The label changed in
  about 25 ms, so it does not tell that the machine has restarted. The test waits for the label
  and moves on, so it overlaps switches too.
- Overlapping switches log `The machine is not ready (is a ROM loaded?)` (from `PCE_STApp`). With
  the waits for "machine ready" between the steps the error did not appear (one run each).
- Stress run in the browser console (30 switches 5 ms apart, last one asked for `kept_tos`): the
  machine ended running with a ROM loaded, but the label said `EmuTOS` and the selector said
  `kept_tos`. Which ROM was really running was not checked.
- **Not shown:** that this is what made the test fail. A normal run of the same steps finishes in
  ~185 ms, far below the test's 15 s limit, so the failing run needed something to stall.
- **Priority:** low. Nobody switches ROMs several times within milliseconds, EmuTOS is the default
  and few ROMs are kept. Nothing was changed in the code or in the test.
- **If it is fixed:** queue the ROM switches so they run one at a time in the order asked, and
  write the regression test first (several switches without waiting; label, selector and
  `romLoaded` must match the last one asked; it must fail today).

## Finding 31: Pasti (.stx) images (2026-11-16)

- PCE already **loads** `.stx` (its PSI code) from the extension, and a synthetic image (built from
  a `.st` by `tests/core/stximage.js`) shows exactly the same A: window as the `.st`. But its loader
  keeps only the sectors (see finding 32), so the page no longer mounts `.stx` directly: it converts
  it to PRI and mounts `/disks/fdN.pri`.
- PCE **cannot save** `.stx`: `psi_save_stx` always fails. After a guest write, `pce_st_disk_flush`
  returned 0 and the file was left **empty (0 bytes)**, which the library would have stored as a new
  revision. So `.stx` is read-only: `PCE_STApp` and the automation keep the original bytes, never
  flush or read the file back, and report `readOnly: true` and `modified: false`. Writes are not
  blocked (a write-protected disk would also stop TOS noticing a disk change, finding 27): they live
  in the machine's memory and are lost on eject. A test shows the empty file when the guard is
  removed.
- The library stores `.stx` as it is (format `stx`, no conversion), without revisions from the
  machine; verification and the FAT12 file view are not available for it. Packages and remote sync
  accept the type.
- Tried with 12 real Pasti images (a games compilation, not in the repository; read from outside it):
  all insert without error. Title or menu screens were seen for Afterburner, R-Type, Space Harrier,
  Double Dragon and Black Lamp / Out Run; Gauntlet II sat on "LOADING"; **Super Hang-On stayed
  black** after ~56 s. The other five were not looked at. PCE ignores the raw track image and most of
  Pasti's timing, so protected disks can fail: investigate per disk.

## Finding 32: Pasti protections need the raw track image (2026-11-17)

- **Cause.** A Pasti track holds a sector table (what Read Sector and Read Address see) and,
  on protected disks, a raw track image (what Read Track sees). PCE's loader (`psi-img-stx.c`)
  keeps only the sectors and rebuilds a standard track. Afterburner (Power Pack) does Restore
  twice and a Read Track on track 0, and then shows its own "INSERT DISK B" message: a failed
  protection check, not a drive-count problem (`_nflops` is 2).
- **How Hatari does it** (studied, not copied): a byte-level controller that answers each
  command from the right source: sector table for Read Sector / Read Address, track image for
  Read Track. PCE's WD1772 is bit-level (one stream per track), so there is nothing to answer
  from.
- **What the real files show.** On Afterburner the track image and the sector table
  **disagree** (on track 0, 316 of the boot sector's 512 bytes differ; some IDs carry head
  `0xF7` in the table and `0x00` in the image). Read Track dumps show an address mark as
  `xx A1 A1 FE` (the first sync byte comes out as another value), so the image cannot be encoded
  as one consistent bit stream. Using the image alone leaves the disk unbootable.
- **Solution (two views, no change to PCE's sources).** `web/js/core/stx_convert.js` converts
  one `.stx` into two PRI files: the *sector view* (the image's gaps with the table's IDs, CRCs
  and data written over it; tracks without an image are built from the table) and the *raw view*
  (the image untouched). The core (`core/st_glue.c`) mounts the first as the floppy and attaches
  the second to the drive: it replaces the controller's track hook, and a link-time wrap of
  `wd179x_set_cmd` (`-Wl,--wrap`, as for `time`) switches the view when a Read Track starts or
  ends, dropping the controller's cached track with `wd179x_flush`. Floppies without a raw
  view are not affected. `pce_st_stx_raw_attach` / `pce_st_stx_raw_clear`, API version 5.
- **Result.** Afterburner no longer asks for disk B and loads its graphics. Then it showed
  "ADDRESS ERROR" and an empty play area. **That is not a disk problem; it is the video frequency.**
  The game reads the Shifter's sync mode (`$FF820A`, bit 1: 0 = 60 Hz, 1 = 50 Hz); with 60 Hz
  (what the bundled EmuTOS **US** sets) it takes a branch that uses `A0 = $FFFF8055` (its hardware
  base pointer) as a data pointer: an odd address, hence the address error (68000 frame: access
  `$FFFF8055`, instruction `MOVE.W (A0)+,A4` at `$4020`). The disc is a PAL (UK) edition. With
  `$FF820A = 02` poked before starting, the game plays (score, enemies, stages). How it was found:
  the address-error vector (`$000C`) led to the game's handler, whose stack frame gave the faulting
  code; the check also showed every sector read lands in RAM exactly as the table says (885 of 885
  through the controller, 0 mismatches in the final load), and that the failure is identical with
  and without the raw view. **Confirmed on the real thing:** with TOS 1.02 UK (a PAL ROM, uploaded
  with the ROM button) Afterburner loads and plays. Gauntlet II, which sat on "LOADING" before, also loads and plays
  (same ROM, same conversion). Hatari's FDC trace agrees with PCE's for the first 353 sector reads
  (same order, DMA addresses and counts).
- **Not represented:** fuzzy bits, variable read timing per sector (revision 2 tables) and weak
  bits. Conversion takes ~0.5 s per disk (~4 MB for both views) and is cached per mounted disk.
- **Tests.** `tests/library/stx_convert.test.js` (structure of the converted tracks, read back
  with an independent MFM decoder; flags; the missing third sync byte; invalid input) and, in
  `core.test.js`, three tests that drive the controller directly: Read Sector sees the table,
  Read Track sees the image (and back), no raw view means no difference, the raw view does not
  outlive the floppy. Checked by breaking the view switch and `pce_st_stx_raw_clear` on purpose.
- **Checked by hand (user, 2026-11-19):** real `.stx` games run with the bundled EmuTOS (US);
  those that failed with it, such as Afterburner, run with TOS 1.02 UK. This agrees with the
  50/60 Hz cause above (PAL editions). Problems found in use will be handled as they appear.
- **Not verified:** the other real discs beyond Afterburner and Space Harrier (same result as before for
  the latter); snapshots with an STX floppy mounted (the raw view is not part of the saved state);
  the page in a real browser with the worker loading `stx_convert.js` is covered by the browser
  suite only through the existing `.stx` tests.

## Finding 33: new defaults, and the Work layout on a phone (2026-11-20)

- **Decision (user):** a first visit opens with the **CyberDeck** theme (`classic`) and the
  **Work** layout; unknown stored values fall back to them. Browser test: "a first visit
  opens with the CyberDeck theme and the Work layout...". Two existing tests encoded the old
  defaults and were changed with the user's approval: the interface test now expects
  `classic`, and the theme selector test picks Atari ST (picking the default could not fail).
  The Work layout test now switches to Emulation first to see the panel appear.
- **Bug it exposed (pre-existing):** the layout was applied only at startup. With the Work
  layout, a viewport that shrank to phone width (rotated tablet, narrowed window) kept the
  library open, which on a phone is a full-screen sheet over the screen. Before, only users
  who had chosen Work could see it; with Work as the default, the existing test "on a phone
  the library opens as a full-screen sheet..." failed. Fix: `ui.js` applies the layout again
  when the viewport crosses the phone breakpoint. New test: "crossing the phone breakpoint
  applies the Work layout again..." (fails without the fix).
- **Not verified:** a real tablet rotating across the breakpoint (only emulated viewports).

## Finding 34: ACSI hard disks, step 1: core and image builder (2026-12-03, branch `harddrive`)

- **Decisions (user):** disks of up to **32 MB**; two units, **C: and D:**; **no revisions or
  history** in the library; upload to WebDAV **by hand only** (a button); a panel of their own,
  separate from the floppy library; mounting or unmounting asks with a popup, because it only
  takes effect after restarting the machine; **snapshots are refused while a hard disk is
  mounted** (option "a"), and so is restoring one, so a machine state can never meet a disk
  that changed after it was taken.
- **What PCE already had:** ACSI and DMA emulation (`acsi.c`, 8 units, disks 128-135) and raw
  images that write through (every sector is flushed to the file at once). No patch to PCE was
  needed: the glue gained `pce_st_hd_attach/detach/attached/writes` (interface version 6, see
  `CORE_API.md`); the write counter wraps `dsk_write_lba` at link time.
- **Image layout** (`web/js/core/hd_image.js`): AHDI root sector, one partition from sector 2,
  "GEM" under 16 MB and "BGM" above, FAT16 with 2 logical sectors per cluster and at most
  32767 logical sectors (a signed 16-bit BPB field), so a 32 MB disk has 1024-byte logical
  sectors and 16347 clusters. This keeps under 16384 clusters, the conservative choice for
  Atari TOS versions; EmuTOS reads it (tested). 5 MB is the minimum (under ~4085 clusters
  EmuTOS would take it for FAT12).
- **What EmuTOS does:** boot time is unchanged with zero, one or two disks (~3.2 s of wall
  clock for 2400 frames in each case); `_drvbits` is 0x3, 0x7 and 0xF; the desktop shows "DISK C"
  and "DISK D" icons; creating a folder on C: takes ~300 frames (a floppy needs ~1200).
- **Tests:** `tests/library/hd_image.test.js` (12 tests: geometry at fixed byte offsets for 5,
  16 and 32 MB, files and FAT chains, invalid input) and six core tests (C:/D: detection,
  listing, a guest write in the file without a flush, a disk attached at run time appears only
  after a reset, detach, invalid units and files). The guest-write test was checked by
  breaking the counter on purpose (it fails). The version test now expects 6.
- **Environment:** the Ubuntu WSL used before was gone; a fresh Ubuntu 26.04 with Node 22.22,
  emsdk 7.0.0 and Google Chrome 158 builds the core in 40 s; all five suites pass.
- **Not verified:** an Atari TOS with a hard-disk driver (AHDI, ICD, HDDRIVER) on these
  images; images made by other tools (Hatari's, DOS-partitioned ones).

## Finding 35: ACSI hard disks, step 2: `PCE_STApp` and the automation API (2026-12-03)

- **Model (both APIs, same rules):** a mount or unmount on a machine that has not run yet
  applies at once; on a machine that has run it is **pending** until the next reset or power
  cycle (boot), because TOS only looks for hard disks when it boots and swapping an image under
  a running GEMDOS (which caches the FAT) would corrupt the new disk. Pending changes are applied
  before the reset. The state reports each unit as `{disk: {name, size, modified} | null,
  pending: null | {action: "mount", name} | {action: "unmount"}}`. `modified` follows the core's
  write counter; reading the disk (`flushHardDisk` / `readHardDisk`) clears it. A power cycle
  reads the image back and attaches it to the new machine, with its writes.
- In the page the disk that leaves at a restart comes back in a `hardDiskReleased` event with
  its final bytes (for the library to keep). Snapshots (save and load) are refused while a
  disk is mounted or pending (`HardDiskMountedError` in the page, `hard_disk_mounted` in the
  automation); a refused load leaves the machine alone (tested by the state hash).
- **Found while testing:** a disk **only in unit 1 shows as C:**, not D: (TOS letters the
  partitions it finds in order). Core test: "a disk in unit 1 alone is C:". The panel must say
  so (or fill C: first).
- **Test trap:** with a hard disk, `runUntilStable` returns when the background is still but
  before the desktop icons are drawn (frame ~1009); the hard-disk automation tests run 400
  frames more. A double click there landed on nothing and the "guest write" test failed.
- **Tests:** six automation tests (mount before boot, pending mount and eject until a reset,
  guest write → modified → read back → survives a boot, snapshots refused, bad input) and three
  browser tests through the proxy (pending mount then C: after a power cycle, flush and the
  released event, snapshots refused). All were run before the code existed and failed.
- **Next steps:** the library store (one copy per disk, no revisions), the hard-disk panel with
  the restart popup and "create blank disk", saving guest writes after a quiet period, and the
  WebDAV upload button. The snapshot panel was not changed: how it shows the refusal has not
  been checked yet (step 4, with the panel).

## Finding 36: ACSI hard disks, step 3: library and panel (2026-12-03)

- **Decision (user):** if C: is empty, the interface does not offer D:. The hard-disk library
  enforces it for everyone (D: only while C: holds a disk; C: cannot be emptied before D:).
- **Library** (`hd_library.js`, `LIBRARY.md` "Hard-disk library"): one copy per disk, no
  revisions, remembered mounts. **Panel** (`harddisk_ui.js`, server button in the toolbar and
  "Hard disks" in the phone's tools sheet): create (8/16/32 MB), upload, mount in C:/D:,
  unmount, download, delete; a dialog offers *Restart now* / *Later* when a change waits for a
  restart.
- **Start-up order:** the remembered disks are attached after the machine is created and before
  `start()`, so TOS sees them on the first boot with nothing pending.
- **Saving:** the page state now carries each disk's `writes` counter; the panel saves the disk
  into the library once the counter has been still for 3 s, when the disk leaves the machine at a
  restart, before a download and on `pagehide`. A disk read while GEMDOS is in the middle of a
  change could be inconsistent, which is why it waits for the guest to be quiet.
- **Tests:** 10 library tests in Node and three browser tests (panel: create, D: refused while C:
  is empty, restart dialog, *Restart now*, *Later*, C: locked while D: is set, snapshot panel
  refusal; a guest write saved into the library; C: and D: back after a reload with no restart).
  Checked by breaking on purpose the quiet-period save, the restore at start-up and the D: rule:
  each made its test fail. `tests/browser/cdp.js` now also empties `pce_st_hd_library` when a
  test page closes.
- **Looked at** (headless Chrome screenshot, CyberDeck theme): the panel below the floppy library
  in the Work layout, and the dialog.
- **Not verified:** the panel on a real phone (only the markup of the tools-sheet entry and the
  one-panel-at-a-time rule, which follow the snapshot panel); IndexedDB limits with several 32 MB
  disks in real browsers (Firefox, Safari); what happens if the page closes while a 32 MB save is
  still being written (`pagehide` is best effort).
- **Next step:** the WebDAV upload button.

## Finding 37: ACSI hard disks, step 4: to and from the WebDAV server (2026-12-04)

- **Decisions (user):** uploading a disk whose name is already on the server **asks, then
  overwrites**; besides uploading, disks can be **brought back** from the server (this needs
  PROPFIND, a new CORS requirement, accepted).
- **How:** `web/js/app/hd_remote.js` (`PCE_STHardDiskRemote`) over remote sync's own WebDAV
  client, which `PCE_STRemoteSyncUI.init` now returns (`getClient`, `onChange`); the panel's
  buttons are disabled until remote sync is connected. Files live in `harddisks/<name>`; HEAD
  before the PUT gives size and date for the question, and the PUT carries `If-Match`
  (`If-None-Match: *` for a new file), so a file changed by another browser while the user was
  deciding is not overwritten. A mounted disk is saved from the machine before it is uploaded.
  The client gained `list(folder)` (PROPFIND, Depth 1) and `parseMultistatus`, a tolerant
  regex reader (any namespace prefix, relative or absolute hrefs), because workers and Node
  have no XML parser. `head()` now also reports `size` (Content-Length).
- **Tests:** `tests/library/hd_remote.test.js` (13: multistatus in Nextcloud, default-namespace
  and `D:` forms; empty or missing folder; upload creates the folder; odd names with `#`, `%`
  and spaces; ask/accept/decline; a change on the server while asking; wrong password;
  download and a missing file) and one browser test (buttons off until connected, upload,
  decline, replace, list, add back as `Work (2).img`, compared by SHA-256). The mock WebDAV
  server answers PROPFIND like Nextcloud and sends Content-Length on HEAD. Checked by breaking
  on purpose the `If-Match`, the parser's self-entry filter and the panel's question: each made
  its test fail. All five suites pass (core 39 s, library 5 s, automation 63 s, MCP 2 s,
  browser 94 s under WSL).
- **Build trap (2026-12-04):** the core could no longer be built on this machine; see finding 38.
- **Not verified:** a real Nextcloud (PROPFIND answer, ETag on HEAD, CORS with PROPFIND and
  Depth); uploads of 32 MB disks over a slow connection (no progress is shown).

## Finding 38: the core stopped building on a Windows drive under WSL (2026-12-04)

The project is developed on three machines. On one of them (Windows 11 with WSL 2, the
repository on `C:` and built through `/mnt/c`), `scripts/build-core.sh` had worked on
2026-11-19 and failed on 2026-12-04.

- **Symptom.** `configure` stopped with "C compiler cannot create executables". Its log showed
  `llvm-objcopy: error: 'a.wasm': No such file or directory`, although `a.wasm` was on disk.
  A one-line C program failed the same way in any folder on `/mnt/c` and built fine in `/tmp`.
- **Cause, narrowed down with plain file operations** (Python in WSL; no tracing tools were
  installed): on `/mnt/c`, a file that has just been **renamed** is invisible for about 3 to 13 ms
  (`stat` and `open` answer `ENOENT`), whatever its extension and in any folder; then it
  appears. Writing, `mmap`, `fchmod` and the rename itself work. WSL's own disk never shows
  it. `llvm-objcopy`, which `emcc` runs after every link, writes a temporary file, renames it
  over the output and opens it at once, so it always falls into that window.
- **What changed on that machine** between the two dates: WSL did not (3.0.5, installed
  2026-10-29); a Windows security update (KB5132061, 2026-11-23); and the **CrowdStrike Falcon
  sensor** (updated 2026-12-01 21:14, reboot at 21:40). An endpoint-protection file-system
  filter that inspects renames would explain a window of a few milliseconds, but this is
  **not confirmed**: listing the filters (`fltmc`) and the exclusions needs administrator
  rights. The other two machines may not have the problem at all.
- **Second fault it exposed:** the script deleted `build/out/` before building, so the failed
  build also removed the previous core and every suite failed afterwards (it happened twice
  that day, once from a build started by hand).
- **Change (decided with the user):** `scripts/build_dirs.sh` chooses the work directory: on
  WSL with the project under `/mnt/*`, `~/.cache/pce_st_build/<name>-<checksum of the path>`
  (one per checkout, reused between builds); otherwise `build/`, as before (Linux, a project
  inside WSL, GitHub Actions). `PCE_ST_BUILD_DIR` overrides it (`PCE_ST_BUILD_DIR=build`
  restores the old behavior). The script links into `<work>/stage/` and only then **copies**
  the two files into `build/out/` (a copy, not a rename, so the window does not matter), so
  a failed build leaves the previous core in place. The output path is unchanged, so the tests,
  `serve.js` and `make-dist.sh` are not affected.
- **Tests:** `tests/library/build_script.test.js` (10): the directory choice in each case, and
  the whole script run in a temporary copy of the project with a fake PCE tree and a fake
  `emcc`: a success fills `build/out/` and writes nothing else into the project's `build/`; a
  failure in `configure` leaves the old core. Both end-to-end tests failed with the old script.
  The real build from `/mnt/c` then took 21 s on that machine.
- **Not verified:** the other two machines (they should take the same path if they build on
  a Windows drive under WSL, and the old one otherwise); whether an exclusion in CrowdStrike
  removes the window.
- Leftovers of earlier builds in the project's `build/` (`pce-src/`, `bin/`, logs) are no
  longer used on WSL with `/mnt/*` and can be deleted.

## Finding 39: activity LEDs for the hard disks (2026-12-04)

- **Request (user):** LEDs for C: and D:, like the floppy drives'.
- **Core (interface version 7):** the link step now also wraps `dsk_read_lba` (as it already
  wrapped `dsk_write_lba` for the write counter); both wrappers set bits that
  `pce_st_hd_activity` returns and clears (bit unit * 2 = read, unit * 2 + 1 = write, the
  layout of `pce_st_disk_activity`). No change to PCE's sources. Cost: one OR per ACSI
  command. The bits follow the unit, not the letter TOS gives it.
- **Page:** `PCE_STApp` reports it next to the floppy activity (`hardDiskActivity` event,
  `onHardDiskActivity` in the proxy, `{unit, operation}`; a unit read and written since the
  last report counts as a write). The panel has a LED next to "C:" and "D:" in the static
  markup, with the floppy LEDs' sprite and classes: green while reading, red while writing,
  blinking until the last event is 900 ms old. Only the LED's class changes, so redrawing the
  panel never restarts the animation (the lesson of finding 29). The automation API reports no
  activity (it does not for floppies either).
- **Expected behavior:** TOS reads the hard disks at every boot, so the LEDs blink at each
  restart.
- **Tests:** three core tests (boot reads C: and D: without writes and reading clears the bits;
  creating a folder writes C: only; no disks means no activity, and a disk alone in unit 1 sets
  the unit-1 bit) and one browser test (the C: LED reads during boot and goes off afterwards; D:
  never lights; the proxy reports reads on unit 0 only). All failed before the code existed.
  The browser test was also checked by breaking on purpose the panel's wiring and the switch-off
  timer: each made it fail. The interface-version test now expects 7.
- **Not verified:** how the LEDs look on a real phone (the tools sheet shows the same panel).

## Finding 40: adding files to an existing floppy (2026-12-04)

- **Request (user):** upload one or more `.prg` files, or a folder, into a `.st` floppy of the
  library, to move files to and from the ST (getting files out already worked: the contents
  view downloads any file). Decisions: a floppy in a drive is ejected, written and inserted
  again; when names exist, ask once whether to replace them.
- **Code:** `PCE_STImage.addFiles` (`st_image.js`) writes into any FAT12 floppy from its boot
  sector, so 360K, 800K and other geometries work as well as 720K. It works on a copy, so an
  error never leaves a half-written image. `library.addFilesToFloppy` (`disk_library.js`)
  ejects a mounted floppy (taking the guest's changes), writes a revision and inserts it
  again in the same drive, also when adding fails. Contents view: *Add files* and *Add a
  folder* buttons (only for `.st` entries); a dry run on the current image gives the size
  error and the names to replace before anything is written. A folder keeps its own name
  (unlike *floppy from a folder*, where its contents become the root).
- **Why eject and insert:** TOS caches the directory and the FAT. Checked on purpose: with the
  disk change hidden (no `pce_st_disk_hold_empty` and no 0.5 s gap, see finding 27), creating a
  folder after adding a file wrote TOS's cached directory back and the added file was gone.
  With only `hold_empty` removed (the 0.5 s gap kept), EmuTOS still noticed, presumably through
  its own "maybe changed" timeout; the page keeps both.
- **Tests:** `tests/library/st_image_write.test.js` (17: byte offsets of the entry, both FATs,
  `.` and `..`, folders merged, a fragmented floppy, a growing folder, a full root, the exact
  free space, `~N` names, conflicts, 360K and 800K), `tests/library/disk_library_add_files.test.js`
  (7, drives mocked: eject/insert order, the guest's unsaved changes kept, remount after an
  error, replace, target folder, `.prg` refused), one core test (EmuTOS runs from a new AUTO
  folder a program that `addFiles` wrote into non-contiguous clusters; it writes a marker
  from its last cluster) and two browser tests (the panel flow with the question, a refusal
  and the size error; a file added to the floppy in A: survives a later guest write). Each was
  checked by breaking the code on purpose (FAT copy, free-cluster search, `..`, freeing
  replaced clusters, the conflict check, the remount, the cluster links, the disk change).
- **Checked by hand (user, 2026-12-04):** with Atari TOS 1.04 and EmuTOS, loose `.prg` files
  added to a new floppy run without problems, and files added to the floppy in A: survive a
  later write from TOS (TOS 1.04 notices the disk change too).
- **Drag and drop (user request, same day):** files and folders dropped on the contents view
  are added to the folder on screen, as images dropped on the library list are added to the
  library. Dropped folders are walked with `webkitGetAsEntry` and keep their name and
  subfolders; a drop on an entry that takes no files is refused with a message. Browser test:
  a real drop through `Input.dispatchDragEvent` (new `page.drag` in `cdp.js`) of a file and a
  folder with a subfolder into a subfolder of the floppy, and a refused drop on a program; it
  fails when dropped folders are ignored. Trap found on the way: `dropEffect = "none"` in
  `dragover` makes Chrome cancel the drop without a `drop` event (now in `WEB.md`).
  Checked by hand by the user: dragging from the desktop's file manager works.
- **Checked by hand (user):** an open desktop window of the drive does not refresh by itself
  after files are added, in EmuTOS and TOS 1.04. This is how a real ST behaves: inserting a
  floppy reads nothing, TOS only looks at the disk-change line when it next accesses the
  drive; the window shows the new files once it is closed and opened again.
- **Browser of the hand checks:** all of the user's checks above (and the fix of finding 41)
  were done in **Firefox**, including the buttons and the drag from the file manager; the
  automated tests run in Chrome only, so both browsers are covered.
  In Firefox the user dropped files and folders with files, all at once, on the contents view:
  everything was added.
- **Not verified:** Safari (folder picker `webkitdirectory`, folder drops `webkitGetAsEntry`).

## Finding 41: a hidden library came back when the screen was clicked (2026-12-04)

- **Report (user):** after hiding the floppy library with its toolbar button, clicking the ST
  screen showed it again.
- **Cause:** `ui.js` picked the layout buttons with `[data-layout-scheme]`, which also matches
  `<main class="layout">` (the attribute `applyLayoutScheme` sets on it). The layout element got
  the buttons' click handler, so any click inside it (the screen, the empty area) applied the
  Work layout again, which shows the library; it also got the buttons' `active` class and
  `aria-pressed`. Found by recording the stack of every change to the panel's `hidden`.
- **Fix:** the selector is `button[data-layout-scheme]`.
- **Test (browser):** "a library hidden with its button stays hidden when the screen is
  clicked" (a click that captures the mouse, and one on the empty area of the layout; the
  layout has no `aria-pressed`). It failed before the fix.

## Finding 42: remote sync could wipe the remote library (2026-12-11)

- **Cause:** `getManifest` and `exportPackage` did not wait for the library to load, and a
  failed load looked like an empty library. A browser that had synced before could publish
  an empty `library.json` (or `workspace.pcest`): during a slow load, after a failed load,
  or after the library data was cleared while the sync settings stayed. "Delete unused
  remote files" then removed every blob. A second fault: a sync dropped one of two disks
  with the same content in different folders (or in A: and B:).
- **Fix** (`REMOTE_LIBRARY_SAFETY.md`): five layers for the whole-library scope (wait for
  the load, a blank browser only downloads, back up before replacing, cleanup ignores an
  empty index, an entry leaves only with a deletion record). The mounted-disks scope has
  the first three, and also refuses to publish while the floppies could not be mounted
  again at startup. No new WebDAV methods or CORS headers.
- **Tests:** `tests/library/remote_library_safety.test.js` (17). 15 of them failed before
  the fix (one is a control; one was added later). Each layer was removed on purpose and
  a test failed.
- **Not verified:** the race in a real browser (reproduced with a simulated IndexedDB); a
  real Nextcloud with the backup files.

## Finding 43: Shadow of the Beast intro was corrupt: Timer B drift and mixed resolutions (2026-12-11)

- **Report (user):** the intro of disk 2 showed the picture twice, with a brown band that
  moved up, and the scroll text never appeared. Same result with EmuTOS, TOS 1.04 and
  TOS 1.02 UK. It works in Hatari. The user suspected the sweep or the number of lines.
- **How it was found:** a Node script boots disk 1, presses space and fire, swaps in disk 2
  and logs every write to the video registers with the line and the clock. The program
  writes the shift mode (`$FF8260`) from Timer B, which fires every 50 lines. The line of
  the writes went down by one every frame.
- **Cause 1 (the user's guess was right): the frame had one line too many.**
  `st_video_clock` kept the blank signal off on line 200 and ended the frame on line
  `vb2 + 1`. So a frame had 314 lines, not 313 (50 Hz) or 264, not 263 (60 Hz), and Timer B
  (it counts the end of each displayed line) got 201 events in a frame, not 200. A program
  that sets Timer B once and does not set it again each frame (here: count 50, four times a
  frame) drifts by one line per frame. Real frame: 313 / 263 lines, 200 displayed lines.
- **Cause 2: no support for a change of resolution inside a frame.** After the drift was
  fixed, the lower 50 lines were black. The program shows the picture in low resolution
  (320) and, from line 150, the scroll text in medium resolution (640). PCE drew medium
  lines (640 pixels) in a buffer of 320 pixels per row, so the rows were shifted.
- **Fix** (`third_party/pce/src/arch/atarist/video.c`, `video.h`): (1) the blank signal
  starts on line `vb1` and the frame ends on line `vb2`. (2) The frame has one width. When
  a medium line comes after low lines, the rows already drawn are widened in place (each
  pixel twice) and the frame is 640 wide. Low lines in a 640 frame are drawn with doubled
  pixels. The next frame starts 640 wide if the last one had a medium line. A frame with no
  medium line is 320 wide again. The shell already accepts a change of size at any time
  (`WEB.md`).
- **Tests (core):** `timer B counts one event for each displayed line` (color 200, mono
  400), `a frame lasts exactly 313 lines of 512 cycles at 50 Hz (263 of 508 at 60 Hz)`, `a
  frame that goes from low to medium resolution is 640 wide and the lines drawn before are
  doubled`, `after a mixed frame the screen goes back to 320 wide ...`. All five failed
  before the fix (201 events, 401 events, 264 lines, width 320, width 320).
- **Checked by hand:** the intro of disk 2 with TOS 1.04, TOS 1.02 UK and EmuTOS: the picture
  and the scroll text are right.
- **Checked by the user (2026-12-11):** the page in Firefox with the game: it works and the
  game is playable.
- **Not verified:** other programs that change the resolution inside a frame, a mid-line
  change of the shift mode (PCE draws a whole line when the line starts, so tricks inside
  one line are still not shown).
  The mono monitor still does not draw medium or low lines.

## Finding 44: the Neon Deck page (2026-12-18, branch `neon_deck`)

- **Request (user):** bring the Neon Deck page to pce_ST, as was done for pce_MAC (which
  took it from A8E).
- **What was done:** `web/deck.html`, `web/js/deck/` and the vendored `web/vendor/p5/`
  and `web/vendor/neon-deck/`, copied from pce_MAC and changed for the ST. The design,
  the files and the rules are in `implementation/NEON_DECK.md`. `index.html` and the
  shared modules were not changed: the deck repeats the rules of `ui.js` (EmuTOS as the
  default ROM, 192K user ROMs, memory and monitor, keyboard joystick, gamepad, two mouse
  buttons, floppy save-back, ACSI C:/D: with "D: needs C:").
- **ST changes:** a 4:3 screen that follows the video size; a JOYSTICK panel (port 1) in
  the side column, which switches joystick mode on while it is shown; the 6-row ST
  keyboard (Caps Lock is an ordinary key); MONO/COLOR and the RAM sizes of the ST; drive
  rows A:/B: with EJECT (no eject lock on the ST); the floppy contents view reads FAT12;
  telemetry from the TOS system variables and the TOS header instead of the Mac's low
  memory.
- **Bug found by the new browser test, fixed:** the telemetry showed LOW resolution at
  the EmuTOS mono desktop. EmuTOS writes `sshiftmd` as one byte at `$44C` (the word reads
  `$0200`); Atari's TOS documents it as a word (`$0002`). The deck now reads the OR of the
  two bytes. Regression test in `deck_logic.test.js` (failed before the fix).
- **Layout fixes found by a new test** ("every panel is inside the canvas"): MEDIA is at
  most 260 px high and TELEMETRY moves up so that it fits in the canvas.
- **Function keys (user's request, same day):** F1-F10 at the bottom right of the SCREEN
  panel, as the console keys of A8E's deck. A key is held while the mouse button is down
  (as on the function-key bar of `index.html`). The SCREEN panel's minimum width is now
  520 px; the status line is shortened to the space left between the LEDs and the keys.
  Test first (it failed without the keys).
- **SNAPSHOTS panel (user's request, same day):** at its minimum height (160 px, the size
  in a short window) the text was on top of IMPORT: the four buttons took four rows of the
  112 px wide panel. Now the buttons are in a 2 x 2 grid (SAVE, LOAD, EXPORT, IMPORT), the
  slot is in short lines (state, short date, ROM, monitor, memory and size) and the
  hard-disk rule is in the tooltips of SAVE and IMPORT. Test first ("the SNAPSHOTS panel at
  its minimum height ..."). pce_MAC and A8E had the same problem; fixed there too.
- **Short windows (user's request, same day):** the left column (DECK TOOLS to y = 288,
  PANELS 300 px, SNAPSHOTS 160 px) needs a canvas 780 px high; below that SNAPSHOTS was
  partly below the canvas. Now, when it does not fit, SNAPSHOTS goes to the right end of
  the low row; in WORK the library is narrower (it ends a gap before it). In EMULATION the
  low row can be below the screen, so the panel is never placed below the canvas. Tests
  first, over 8 window sizes from 1100 x 700 to 2560 x 1440 (`deck_logic.test.js`).
  Same fix in pce_MAC and A8E.
- **DONE in finding 45 (was PENDING, agreed with the user on 2026-12-18), layout found by the same
  check:** in short windows and in
  EMULATION the default rectangles break other rules: in EMULATION the low-row panels
  (keyboard, joystick, library, hard disks) are below the canvas at 1366 x 768,
  1280 x 800, 1920 x 1080 and 2560 x 1440 (they open off-screen from their launchers);
  REMOTE SYNC is below the canvas under 800 px; MEDIA overlaps DATA FEED (WORK), REMOTE
  SYNC (STORAGE) and TELEMETRY (EMULATION) under about 820 px; the library and the hard
  disks are under their minimum height in some sizes. A fix needs a layout rule for each
  column (what moves or hides when a column is too short).
- **Tests:** `tests/library/deck_logic.test.js` (33) and `tests/browser/deck.test.js` (22,
  with EmuTOS; the telemetry test reaches the desktop with turbo). Checked that the
  browser tests can fail: without the joystick guard, the JOYSTICK test fails.
  Flaky once in the full run (2026-12-18): `browser.test.js` "a loaded ROM is kept in the
  ROM library and chosen again after a reload" ("timed out waiting for: ROM removed");
  it passed on two reruns with `--only`. Not changed.
- **Not verified:** real touch devices (the long press for the right button), Firefox and
  Safari, a HiDPI screen, a physical gamepad on the deck, a real WebDAV server from the
  deck, the CRT filter on a real GPU, color resolutions on the deck. The legal review of
  p5.js (LGPL-2.1) and Neon Deck (no license file) is open (`NEON_DECK.md`).
- **Not ported:** the hard-disk server copies, building a floppy from loose files or a
  folder, adding files to a library floppy.

## Finding 45: the deck layout in short and narrow windows (2026-12-18, branch `neon_deck`)

- **Request (user):** the PENDING item of finding 44, in the four projects together.
- **Problem:** at the old minimum canvas (1100 x 700) there is not enough room for every
  panel at its minimum size: the side column needs 850 px in EMULATION (MACHINE 200,
  MEDIA 250, TELEMETRY 340), the STORAGE low row needs 620 px (library 320, hard disks
  290). Also `deck.html` had `overflow: hidden`, so the parts of the canvas outside the
  window could not be reached (the browser tests use a 1000 px wide window).
- **Decision (user):** the canvas grows, and the page scrolls in a smaller window. No
  overlap, and every panel keeps its minimum size.
- **Fix:** `deck_logic.MIN_CANVAS` (1140 x 850) is the minimum canvas of Neon Deck
  (`minCanvasWidth/Height`). `defaultPanels` has one rule for each column: the side
  column stacks MACHINE, MEDIA and the panel under it (MEDIA gets shorter, to 250 px,
  for TELEMETRY's 340 px); the low row is at least 220 px high and stays inside the
  canvas (in EMULATION it opens over the bottom of the screen); SNAPSHOTS is always under
  PANELS. The screen follows the window height, not the canvas, so it stays in view.
  `deck.html` has no `overflow` rule now, and the canvas margins are 44 px (the value
  the layout uses), so a vertical scroll bar does not cause a horizontal one.
- **Tests first:** `deck_logic.test.js`: every panel (also the hidden ones) inside the
  canvas at its minimum size, and no overlap between the visible panels, in 10 window
  sizes from 300 x 200 to 2560 x 1440; the side column; SNAPSHOTS; EMULATION; the
  minimum canvas. 7 failed before the fix. `deck.test.js`: "a window smaller than the
  canvas scrolls to every panel; a large window has no scroll bars"; it failed before
  the fix. Results: 35 and 23 passed (Chrome in WSL).
- **Same fix** in A8E (`jsA8E/js/deck/deck_layout.js`, new), pce_MAC and v86_PC.
- **Not changed:** a layout saved by Neon Deck before this fix keeps its old rectangles;
  choose a preset again to get the new ones.

## Finding 46: deck panel headers as tabs (2026-12-19, branch `neon_deck`)

- **Request (user):** panel headers drawn as a tab in the frame color, from the top-left
  corner, as wide as the title, with a diagonal right edge, not as a full-width strip. In
  the four projects (A8E, pce_MAC, pce_ST, v86_PC), to be reviewed by the user.
- **Change:** in Neon Deck (`neon-deck-starter` commit `f6636b5`): a new option
  `DeckAppConfig.panelHeaderStyle` (`"band"`, the default, or `"tab"`), a per-panel
  `headerStyle`, `DeckPanel.resolveHeaderStyle()` and `DeckAppMainLoop.drawPanelTabFrame()`.
  Only the drawing changes: geometry, saved layout and hit testing are the same. The new
  bundle is copied to `web/vendor/neon-deck/neon-deck.js` (before the copy it was the same
  as `neon-deck-starter` commit `5360274`), and `deck_conf.js` sets `"tab"`.
- **Test first:** `tests/browser/deck.test.js`, "panel headers are drawn as a solid tab
  ...": the page style is `tab` and, in the canvas pixels of DECK TOOLS, the tab is in the
  frame color and the area right of the tab, above the body, is not. It failed before the
  change.
- **Results (Chrome in WSL):** `deck.test.js` 24 passed, library 21 files passed.
- **Not verified:** the other themes than the default one, by eye.

## Finding 47: deck popups stay in view in a scrolled window (2026-12-20, branch `neon_deck`)

- **Request (user):** in `neon-deck-starter`'s new visual tester, the alert and confirm
  popups moved the page to the top; the user asked for a fix, and for the new bundle in the
  four projects.
- **Change:** the Neon Deck bundle comes from `neon-deck-starter` commit `fb83a44`.
  `DeckPopup` puts its box in the middle of the part of the canvas that the window shows,
  not in the middle of the full canvas. Before, in a window smaller than the canvas and
  scrolled, the box was out of view and only the dark cover showed. The same commit also
  fixes two widgets that this deck does not use: the `DeckDataTable` header width and the
  `SignalDialWidget` title, which was drawn over the ring. The bundle is copied to
  `web/vendor/neon-deck/neon-deck.js` (before the copy it was the same as commit `f6636b5`).
- **Test first:** `tests/browser/deck.test.js`, "in a small scrolled window a popup opens in view, and the
  page does not scroll": a 600 x 400 window scrolled to the bottom right; an alert box
  must be inside the window and the scroll position must not change. It failed with the
  old bundle (the box was at -198, -139). The first version read the scroll position too
  early, before the scroll bars came, and failed by 16 px in two projects; it now waits
  for the page to settle.
- **Results (Chrome in WSL):** `deck.test.js` 25 passed.
- **Not verified:** a real touch device, Firefox and Safari.

## Finding 48: the Neon Deck page is the main view (2026-12-30)

- **Request (user):** the Neon Deck page is the main view in the four projects, and the
  former page stays as an alternative. **Decision (user):** rename the files, keep no
  `deck.html`, and point every reference to the new names.
- **Change:** `web/deck.html` is now `web/index.html`; the former `web/index.html` is
  `web/classic.html`. The titles do not change. `scripts/serve.js` (`/` goes to
  `web/index.html`) and the redirect page of the published site do not change, so both
  open the deck. The MACHINE panel of the deck has a CLASSIC button (after FULLSCREEN, so
  no list covers it): after a confirmation it opens `classic.html` with the same URL
  options. The classic view has a deck link, `#linkDeckView`, next to the layout buttons
  (style `.viewSwitchLink` in `web/style.css`). The deck's storage keys do not depend on
  the file name (`pageKey`). The comments in `web/js/deck/` and the tests now say
  `classic.html` for the classic view and `index.html` for the deck.
- **Tests changed for the new names (not weakened):** `browser.test.js` opens
  `/web/classic.html`; `deck.test.js` opens `/web/index.html` for the deck and
  `/web/classic.html` where it checks the classic view.
- **New test:** `deck.test.js`, "the deck is the main view: CLASSIC opens classic.html after
  a confirmation, and classic.html links back".
- **Results (Chrome in WSL):** `deck.test.js` 26 passed, `browser.test.js` all passed, library 21
  files passed, `headless.test.js` all passed, `mcp.test.js` passed. The core suite was not run:
  this change does not touch the core.
- **Not verified:** a real phone, Firefox and Safari. The published site changes only
  when the user publishes it.

## Finding 49: the layout preset follows the window (2026-12-30)

- **Request (user):** when the window goes to fullscreen and back, the layout preset fits
  the new size. **Decision (user):** make it an automatic feature of Neon Deck
  (`neon-deck-starter`), so every Neon Deck application gets it, and then use it here.
  Before, only the canvas followed the window; the panels kept the rectangles of the
  window where the preset was chosen.
- **Neon Deck:** a page can give `fitPanels(view, context)`. The framework fits the panels
  at start, on each `windowResized` and on `resetLayout()`, until the user drags or
  resizes a panel (saved as `layoutFitted`). `fitLayout()` applies it again. A refit
  changes only the rectangles, not the visibility.
- **Change:** `web/vendor/neon-deck/neon-deck.js` is the new bundle (built from the
  `neon-deck-starter` commit `4795963`). `web/js/deck/deck_panels.js` gives
  `fitPanels` (`deck_logic.defaultPanels` of the preset in use for the window size), and
  `applyLayoutPreset` calls `fitLayout()` in place of `applyPanelLayout`,
  `syncPanelBoundComponents` and `saveLayoutState`.
- A layout saved before this change is kept as it is (it can be a layout made by hand); it
  follows the window after the next preset choice.
- **New test:** `deck.test.js`, "the preset follows the window (fullscreen on and off)
  until the user drags a panel". With the old `deck_panels.js` it fails ("timed out
  waiting for: STORAGE for 1920x1080").
- **Results (Chrome in WSL):** `deck.test.js` 27 passed. The other suites were not
  run: they do not load the deck.
- **Not verified:** the real Fullscreen API in headless Chrome (the test changes the window
  size, which sends the same `resize` event); Firefox and Safari.

## Finding 50: the deck's library EXPORT gave the text "undefined" (2026-12-30)

- **Report (user, on A8E):** the deck's library EXPORT downloads one file with the text
  "undefined". The same code is in this project's deck.
- **Cause:** `web/js/deck/deck_machine.js` `exportLibrary` read `result.bytes`. The deck's
  library is on the main thread (`web/js/core/disk_library.js`), and its export gives an
  ArrayBuffer in `buffer`. `new Blob([undefined])` is the text "undefined", so EXPORT and
  WORKSPACE always gave a 9-byte `.pcest` file. `classic.html` was not affected: its
  `packageBytes` takes both.
- **Fix:** `packageBytes(result)` in `deck_machine.js` (bytes, else
  `new Uint8Array(buffer)`, else an error in the DATA FEED).
- **New test:** `deck.test.js`, "EXPORT and WORKSPACE download a ZIP package (.pcest), not
  the text 'undefined'". Before the fix it failed: "library.pcest: a ZIP package, got
  {... size: 9, head: [117,110,100,101]}".
- **Results (Chrome in WSL):** `deck.test.js` 28 passed.

## Finding 51: rename a disk of the library (2026-12-31)

- **Report (user, on A8E):** after import and export with duplicate disks, there is no way to
  rename a disk in the library (only folders). The plan was agreed with the user for the four
  projects.
- **Core:** `renameFile(id, name)` in `web/js/core/disk_library.js`. The name is normalized;
  the extension stays (a name without one gets the old one, a name with another
  supported extension, such as `.PRG` for a `.ST` image, is refused). A name
  that another disk of the same folder has is refused, case-insensitive
  (`disk_library_duplicate`). `metaModified` is set, so remote sync carries the rename
  (`applyMetadata` already takes renames). A mounted floppy stays in its drive.
- **Deck:** RENAME renames the selected disk, or else the selected folder, to the NAME field.
  The DATA FEED logs "Renamed X to Y".
- **Classic view:** a pen button on each disk row (`prompt` for the name). The action column
  was 112px with a cell of `width: 11em` (132px), so a sixth button already went to a second
  line. Now the column is 176px, the buttons do not wrap, and the list minimum width is 576px
  (was 512px). Measured in Chrome on A8E (same CSS): one line, row 26px.
- **New tests:** `tests/library/disk_library.test.js` (rename, mounted disk, extension,
  duplicate, blank name, unknown id, manifest); `deck.test.js`, "RENAME renames the selected
  floppy (it stays in its drive); classic.html renames with the pen of its row". The test opens
  `classic.html` with the same URL options (`location.search`), so the page uses the test's own
  libraries (`?library=`).
- **Results (Chrome and Node 22 in WSL):** `disk_library.test.js` passed; `deck.test.js`
  29 passed; `browser.test.js` all tests passed.
- **Not verified:** a rename carried by remote sync to a second machine.

## PCE inside the repository (2026-11-19)

- **Decision (user):** PCE's source is vendored with `git subtree` in
  `third_party/pce/` (PCE.js fork <https://github.com/Leorivasc/pce>, commit
  `b2e4b44cae00`, squashed: one commit, no upstream history). PCE_ST builds from
  its own repository alone, and PCE can be patched here.
- **Check:** the core built from `third_party/pce/` is the same as the one built
  from the external clone: `pce_st_core.js` is byte-identical and
  `pce_st_core.wasm` differs only in 4 bytes, the compile time in PCE's version
  string (`__DATE__`/`__TIME__`). All five suites pass.
- **Line endings:** `.gitattributes` marks `third_party/pce/**` as `-text`, so a
  Windows checkout (`core.autocrlf=true`) keeps LF and `configure`/`make` work.
- **Updating PCE:** `git subtree pull --prefix=third_party/pce
  https://github.com/Leorivasc/pce <full commit> --squash`, then rebuild and run
  every suite. Fetching needs the full hash, not a short one.

### Patches to PCE

Rules: a patch is a generic fix (never for one program), goes in its own commit
(only `third_party/pce/` and its test), comes with a test like any other change,
and is listed here with the reason. Prefer the glue (`core/st_glue.c`) when a
change can live there without tricks.

| Date | Files | What and why | Test |
|---|---|---|---|
| 2026-12-11 | `src/arch/atarist/video.c`, `video.h` | Frame of `vb2` lines (not `vb2 + 1`) and blank from line `vb1`, so Timer B gets 200 events per frame; one frame width, widened when a line is medium resolution (finding 43) | core: Timer B events, frame length, mixed-resolution frame |

## GitHub Pages (2026-11-19)

- **Decision (user):** publish from the `web_publish` branch, built by GitHub Actions
  (`.github/workflows/publish-web.yml`); `dist/` and `build/` stay out of git. The
  workflow builds the core, runs the core, library, automation and MCP suites, and
  deploys `dist/` only if they pass. Instructions in `DEPLOY.md` section 5.
- **Verified here:** `dist/` served under a subpath (`/pce_ST/`, as on Pages) by a plain
  static server redirects to `web/` and boots EmuTOS at 71 fps, 1.00×.
- **Verified on GitHub (2026-11-20):** the first run (started by hand, commit `af655da`)
  built, passed the four suites and deployed in about 3 minutes. The published site
  serves the core as `application/wasm` and boots EmuTOS at 71 fps, 1.00× in headless
  Chrome; the user also checked it in a browser. Before the switch, Pages was set to
  "Deploy from a branch" and served `web_publish` as it is, without `build/out/` (the
  core answered 404).
- **The first push did not start it:** the push to `web_publish` of 2026-11-20 00:10 UTC
  (together with `master`) started no run, and the first one was started by hand. Most
  likely the push arrived before Pages was switched to "GitHub Actions". **Resolved:** the
  next push (`17c9c82`, 00:57 UTC, the new default theme and layout) started the workflow
  by itself (`event: push`); it succeeded and the site serves the new defaults.
- **Not verified:** remote sync from the `github.io` origin (needs option B CORS headers
  on the Nextcloud).

## Input additions (2026-11-17)

- **Keyboard joystick** (toolbar button, remembered as `pce_st_key_joystick`): the arrow keys and
  Left Ctrl drive port 1 (they are not sent to the ST as keys). Turning it on switches the machine's
  joystick mode on, like a gamepad does. Browser test with real key events; it fails if the arrows also
  reach the ST keyboard.
- **Function keys overlay** (`js/app/function_keys_ui.js`): F1..F10 across the top of the screen,
  shown while the pointer is over that band (or for 3 s after a touch). The ST has no F11/F12. The test
  clicks F1 with real mouse events and checks that scancode `0x3B` reaches RAM; it fails if the key is
  not sent.
- **Not verified:** the touch behaviour of the overlay (bar shown for 3 s after a touch, key pressed by
  the same touch once visible) on a real touch device; only mouse events are tested. The keyboard
  joystick with a real keyboard was checked by the maintainer.
- **Rebased onto the hard-disk work (2026-12-09):** core, library, automation and MCP suites pass;
  browser 54 of 56. The two failures ("starts by itself..." and "the CRT filter renders with
  WebGL2...") get `2d` instead of `webgl2` from Chrome 159 on that Linux machine, and fail the same
  way without the overlay. **Not verified** there: the CRT filter.

**MCP server: answers lost at the end of the input (2026-12-14).** When a client wrote its
calls and closed the input, the server stopped before the calls that waited (`system.boot`,
snapshots) had an answer. It now waits for its queue first. Test: the last part of
`tests/automation/mcp.test.js`.

## Next step (phase 2, after step 3)

Done since step 3: snapshot UI, physical gamepad, headless automation + MCP server
(`AUTOMATION.md`), WebDAV remote sync (ported, tested against a mock server; **checked by
hand against a real Nextcloud by the user, 2026-11-19**) and floppies built from
files/folders. Open: breakpoints/stepping in the automation (needs PCE's debugger
exported from the glue); driving the open browser page through MCP; `.dim`/ACSI images
(need real samples). Unverified: real-GPU CRT speed, real touch devices, Firefox/Safari.

## Still to decide

Open questions from `requirements.md` §12 (resolved: WASM, mouse, loop, prefix,
default ROM, language):

- Official hardware references for the ST (hardware manuals, "Atari ST
  Internals") to settle before making compatibility fixes.
- Hardware scope: **by default, ST only**. PCE also offers `mega`
  (`PCE_STConfig` already accepts `model: "mega"`) but it has **not been
  tested**; the STE does not appear in PCE's configuration.
- Desktop (Tauri) and mobile: **deferred**; the mobile layout is inherited when
  the shell is copied.
- Product name (today: prefix `PCE_ST`, repository `pce_ST`).

## License

Code derived from PCE (Hampa Hug, GPL v2) and PCE.js (James Friend, GPL v2), plus
the EmuTOS ROM (GPL). See `COPYING` and `NOTICE.md`. When copying code from
jsA8E, record its authorship and origin commit in `NOTICE.md`.
