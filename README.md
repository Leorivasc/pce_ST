# PCE_ST: Your ATARI ST CYBERDECK

An Atari ST emulator for the browser. The core is PCE (Hampa Hug, GPL v2)
compiled to WebAssembly; the shell (interface, disk and ROM library, snapshots,
WebDAV sync) comes from jsA8E's, and a headless automation API with an MCP
server drives the same core from Node. Status and open work are in
`implementation/NOTES.md`.

**Project language: English.** Documentation, UI text (menus, buttons, labels),
on-screen and error messages, code comments and test names are all in English.
(Conversations about the project may happen in any language.)

## Contents

- [Getting started from scratch](#getting-started-from-scratch)
- [Using the page](#using-the-page)
- [Tests](#tests)
- [Troubleshooting](#troubleshooting)
- [Repository layout](#repository-layout)
- [Documentation](#documentation)
- [Credits](#credits)
- [License](#license)

## Getting started from scratch

Tested on Ubuntu 24.04 with Node 18.19, Python 3.12, make 4.3, git 2.43 and
Chrome 157. Everything that gets installed lives in your home directory; nothing
system-wide is touched.

**On Windows**, use WSL (tested with Ubuntu 26.04): follow the same steps inside
Ubuntu and work on the repository through `/mnt/c/...`. Git Bash is not enough
(no `make`, and `./configure` needs a full POSIX system). Ubuntu's `chromium`
package is a snap, which does not run well under WSL; install Google Chrome's
`.deb` instead and run the browser tests with `CHROME=/usr/bin/google-chrome`.
`.gitattributes` keeps the shell scripts with LF endings even when Git converts
the checkout to CRLF (and PCE's sources in `third_party/pce/` byte for byte).
With the repository on a Windows drive, `scripts/build-core.sh` compiles in WSL's own
disk (`~/.cache/pce_st_build/...`) and copies the result into `build/out/`: on one
of the development machines `emcc` cannot link on `/mnt/c` (implementation/NOTES.md,
finding 38). `PCE_ST_BUILD_DIR=<dir>` chooses another work directory.
Building on a Windows drive takes 1.5 to 2 minutes.
`scripts/serve.js` can also run with Windows' Node.

### 1. System tools

```bash
node --version       # 18 or newer
python3 --version    # 3.x (the script creates the "python" alias by itself)
make --version
git --version
google-chrome --version || chromium --version   # only for the page and the browser tests
```

On Ubuntu/Debian: `sudo apt install nodejs git make python3 chromium`
(or install Chrome). There is no `npm install` step: the project has no
dependencies.

### 2. Emscripten (the WebAssembly compiler)

```bash
git clone https://github.com/emscripten-core/emsdk.git ~/emsdk
cd ~/emsdk
./emsdk install 7.0.0
./emsdk activate 7.0.0
```

Tested version: **7.0.0**. The 1.38.48 that PCE.js's README asks for is not
needed. You do not have to run `emsdk_env.sh` by hand: `scripts/build-core.sh`
loads it itself. If emsdk is installed elsewhere: `EMSDK_DIR=/path/to/emsdk`.

### 3. PCE source code

Nothing to do: PCE's source is in the repository, in `third_party/pce/` (a
`git subtree` of the PCE.js fork <https://github.com/Leorivasc/pce>, commit
`b2e4b44`). The build script copies it to `build/` and compiles the copy, so
`third_party/pce/` is never modified by a build. To build against another PCE
tree: `PCE_SRC=/path/to/pce scripts/build-core.sh`.

### 4. Build the core

```bash
cd /path/to/pce_ST          # your clone of this repository
scripts/build-core.sh
```

It takes 30 s to 2 min, depending on the machine (longer on a Windows drive
under WSL). When it finishes it leaves in `build/out/`:

- `pce_st_core.js` (module) and `pce_st_core.wasm` (~360 KB). They always go
  together. They are replaced only when the build succeeds: after a failed build
  the previous core is still there.

The ROM (EmuTOS 1.4, GPL) is already in `roms/emutos/`; there is nothing to
download.

### 5. Start the page

```bash
node scripts/serve.js            # port 8080
node scripts/serve.js 9000       # another port
```

Open <http://127.0.0.1:8080/> in Chrome or Chromium. It opens the main view, the Neon Deck
page (`web/index.html`); the classic view is `web/classic.html` (the CLASSIC button of the
MACHINE panel), where you press **Start**.
Opening `web/index.html` through `file://` does not work: the browser will not
load `.wasm` or workers from disk, so the server is required.

## Using the page

The page starts the machine by itself (EmuTOS boots in ~18 s of emulated time;
with **turbo** it takes ~3 s). It has the look of jsA8E, with the **CyberDeck**
theme and the **Work** layout (the floppy library next to the screen) by default;
both choices are remembered.

| Control (toolbar) | What it does |
|---|---|
| Play / Pause | Starts or pauses emulation. |
| Reset (circular arrow) | Restarts the machine (power cycle: RAM is cleared; the floppy stays in its drive). |
| Speaker | Audio on/off. |
| ROM (`EmuTOS` + LED) | Loads another 192K TOS or EmuTOS ROM image and restarts. |
| Floppy (disk icon) | Opens a `.st` floppy image in drive A:. |
| Download | Saves floppy A: (with the changes the program made) as a `.st` file. |
| TV | CRT filter on/off (remembered). |
| Expand / window | Fullscreen for the display / for the whole workspace. |
| Chip with arrows | Turbo: run as fast as possible (audio is muted). |
| Mouse | Captures the mouse (same as clicking the screen). |
| Gamepad | Shows the on-screen joystick (port 1). |
| Keyboard with arrows | **Keyboard joystick** (remembered): the arrow keys and **Left Ctrl** act as the stick and the fire button of port 1, and are not sent to the ST as keys. Turning it on switches the joystick mode on. |
| Keyboard | Shows the on-screen Atari ST keyboard. |
| Camera | Shows the snapshot panel (quick slot, export and import). |
| Drive | Shows the floppy library (A: and B:). |
| Server | Shows the **hard disks** (C: and D:). |
| Down arrow (right end) | Shows **Monitor** (mono 640×400 or color 320×200), **Memory** (512K to 4 MB) and **Theme**. Changing monitor or memory restarts the machine. |

- **Mouse**: click the screen to capture it (Pointer Lock); `Esc` releases it.
  Left, right and middle buttons. **Touch**: drag to move the cursor, tap to
  click, long press for right click.
- **On-screen keyboard**: an Atari ST keyboard (two-tone keycaps, function row, cursor
  cluster and numeric keypad). Tap a key to press it; several keys can be held on a
  touch screen. **Shift, Control and Alternate** stay down until the next key is
  released; double tap to lock one (red), tap again to unlock. Keys pressed on the
  physical keyboard light up on it. The `(` and `)` keypad keys are drawn but
  disabled: PCE has no key code for them.
- **On-screen joystick** (the CX40 from jsA8E, port 1): drag the stick, press the red
  button to fire. While it is shown, the numeric keypad keys `8 2 4 6` (and
  `7 9 1 3` for diagonals) move the joystick and `0` fires, because PCE emulates
  the joystick with the keypad. With the **keyboard joystick** button on, the arrow keys
  and Left Ctrl do the same (they work while the screen has focus).
- **Function keys overlay**: move the pointer over the top of the screen to show **F1..F10**
  (the ST has no F11 or F12); click or hold a key to send it. On a touch screen, touch the top
  of the screen to show the bar for a few seconds.
- **Keyboard**: active while the screen has focus or the mouse is captured.
  ST-specific keys: **Help = End**, **Undo = Page Down** (there is no Page Up).
  While the mouse is captured, `Esc` releases it and does not reach the
  program; with the mouse released and the screen focused it does.
- **Pasti `.stx` images** (copy-protected games) open like any other floppy, but are
  **read-only**: what the program writes is lost, nothing is saved back, and the file view
  of the library is not available for them. Some protections may still fail (see `NOTES.md`).
  Games from PAL (European) editions may need a **50 Hz ROM**: the built-in EmuTOS is the US
  one (60 Hz), and some games misbehave at 60 Hz (Afterburner crashes with an address error).
  Load a UK TOS with the ROM button.
- **Floppies**: whatever the program writes to A: stays in memory; use the
  download button to get the updated image. Mounting another image replaces the
  previous one **without downloading** anything that was modified: save first.
- **Files to and from a floppy of the library**: the *View the files on the floppy* button of
  an entry lists its folders and files; each file can be previewed and downloaded. On a `.st`
  floppy, the two buttons next to the download button **add files** or **a whole folder**
  (its name and subfolders kept) to the folder on screen; files and folders can also be
  **dragged** onto the view, as images are dragged onto the library list. Long names become 8.3 (`~2` when
  two shorten alike); if files with the same name are already there, the page asks once
  whether to replace them. Each addition is a new revision of the floppy. A floppy in A: or
  B: is ejected, written and inserted again, so TOS notices the disk change and reads it
  again the next time it uses the drive. As on a real ST, an open window of that drive does
  not refresh by itself: close it and open it again to see the new files. Programs (`.prg`
  entries) and Pasti `.stx` images take no files.
- **Hard disks** (ACSI, C: and D:, up to 32 MB each): the server button opens their panel.
  **Create** makes a blank, formatted disk (8, 16 or 32 MB) in the hard-disk library;
  **Upload** adds an image (raw, 512-byte sectors). **C:** and **D:** mount a disk; D: is only
  offered once C: holds a disk (TOS letters the disks it finds in order, so a disk in D: alone
  would show as C:), and C: cannot be emptied before D:. TOS only looks for hard disks when it
  starts: mounting or unmounting on a running machine asks to **restart now** or later (the
  reset button). What the program writes reaches the disk at once and is saved in the library
  a few seconds after it stops writing. A LED next to C: and D: blinks green while the disk is
  read and red while it is written (TOS reads the disks at every start). The library keeps one copy of each disk: there is
  **no history** of earlier versions (download one to keep it). Snapshots cannot be saved or
  restored while a hard disk is mounted. EmuTOS reads these disks by itself; an Atari TOS
  needs a hard-disk driver installed on the disk. While remote sync is connected (floppy
  library), **To server** uploads a disk to the `harddisks/` folder of the WebDAV folder
  (asking before it replaces a file with the same name) and **From server** brings one back
  as a new disk. Nothing is synchronized automatically.
- **Status line** (bottom left of the screen): fps, speed relative to real time
  and video size. In monochrome at 1× it should read ~71 fps and ~1.00x.
- **URL option**: `?crt=0` / `?crt=1` forces the CRT filter for that session.
- **On a phone** the toolbar's extra controls move to a tools sheet ("More"), and the
  action bar switches between the keyboard and the joystick.

## Tests

```bash
node tests/core/core.test.js        # core in Node: 38 tests, ~1.5 min
for t in library_archive library_package disk_library disk_library_add_files st_image st_image_write snapshot_codec gamepad remote_workspace remote_library remote_library_metadata remote_library_tombstones remote_library_prg_blobs remote_library_safety stx_library stx_convert hd_image hd_library hd_remote build_script deck_logic; do node tests/library/$t.test.js || break; done   # library, ~10 s
node tests/automation/headless.test.js  # automation API: 19 tests, ~2 min
node tests/automation/mcp.test.js       # MCP server over stdio, a few seconds
node tests/browser/browser.test.js  # page in real Chrome: 56 tests, ~2 min
node tests/browser/deck.test.js     # the Neon Deck page in real Chrome: 23 tests, ~30 s
```

- All but the library suite need `scripts/build-core.sh` to have been run first.
- The browser tests start their own server on a free port and launch headless
  Chrome (`CHROME=/path/to/browser` if it is not on the `PATH`).
- A single test: `--only=text` (part of its name), for example
  `node tests/core/core.test.js --only=floppy`.
- Another ROM: `node tests/core/core.test.js /path/to/other.img` or
  `PCE_ST_ROM=...`.
- The tests leave screenshots in `build/out/` (`desktop.png`, `color.png`,
  `click.png`, `floppy.png`).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Missing build/out/pce_st_core.wasm` | The core has not been built: `scripts/build-core.sh`. |
| `configure: error: C compiler cannot create executables`, with `llvm-objcopy: error: '....wasm': No such file or directory` in the log | The build ran on a Windows drive under WSL with `PCE_ST_BUILD_DIR=build` (or an older script). Build without it: the script then works on WSL's own disk (NOTES.md, finding 38). |
| `cannot find emcc or .../emsdk_env.sh` | emsdk is not in `~/emsdk`: install it (step 2) or set `EMSDK_DIR`. |
| `ERROR: ... is not a PCE source tree` | `PCE_SRC` points to a folder without PCE's `configure` and `src/arch/atarist/`. Unset it to use `third_party/pce/`. |
| `configure` or `make` fail with `$'\r'` errors (Windows) | The checkout converted PCE's files to CRLF. `.gitattributes` prevents it; if the files were checked out before it existed, run `git rm -r --cached -q third_party/pce && git checkout -- third_party/pce`. |
| The page shows `Aborted(CompileError ... expected magic word)` | The server returned a 404 instead of the `.wasm`: the core was not built or `build/out/` does not exist. |
| `Failed to execute 'requestPointerLock'` or the mouse is not captured | You must click inside the screen; some browsers require the tab to have focus. |
| No sound | The browser requires a user gesture: press **Start** (it does not start by itself). Check that the speed is 1×. |
| Blank screen for a few seconds | Normal during EmuTOS boot (see above). |
| `Chrome/Chromium not found` in the tests | Set `CHROME=/usr/bin/chromium` (or your browser's path). |
| Chrome does not start in the tests inside a container | The client already uses `--no-sandbox`; if it still fails, check that there is a writable temporary directory. |
| Port in use | `node scripts/serve.js 9000`. |

## Repository layout

```text
core/
  st_glue.c          C glue: replaces PCE's main() and exports pce_st_*
  st_config.js       Builds the core's configuration text (Node and browser)
web/
  index.html, style.css      The page (jsA8E look: toolbar, themes, CRT screen)
  emulator_worker.js         Emulation worker (message dispatcher)
  js/app/                    User interface (ui.js), on-screen keyboard and joystick, entry point
  js/core/                   PCE_STApp (st_app.js), its proxy (app_proxy.js), keymap
  js/render/                 WebGL2 renderer with CRT filter, Canvas 2D fallback, shaders
  js/audio/                  AudioWorklet queue
  vendor/                    Font Awesome and fonts, served locally (no CDN)
automation/          Headless automation API and MCP server (see AUTOMATION.md)
scripts/
  build-core.sh      Builds PCE (clean copy) + st_glue.c -> build/out/
  build_dirs.sh      Where build-core.sh works (WSL's disk for a Windows drive)
  make-dist.sh       Builds the static site for deployment (see DEPLOY.md)
  serve.js           Static development server (no dependencies)
tests/
  core/              Core tests in Node + test floppy images
  library/           Library, sync, image format and .stx conversion tests
  automation/        Headless automation API and MCP server tests
  browser/           Real-Chrome tests + minimal DevTools client
roms/emutos/         EmuTOS 1.4 (GPL) with its license and source link
third_party/pce/     PCE's source (git subtree of the PCE.js fork; patches in NOTES.md)
implementation/      Notes, analysis and technical references
requirements.md      Project requirements and feasibility assessment
build/               Build output (not versioned)
```

## Documentation

- `implementation/NOTES.md`: status, decisions, findings and what is left.
  **Read it before planning** and update it after every improvement.
- `NOTICE.md` and `COPYING`: license and attributions.
- `implementation/CORE_API.md`: reference for the core's functions (`pce_st_*`).
- `DEPLOY.md`: publishing on an Apache server (static files, WebDAV and CORS).
- `AUTOMATION.md`: headless automation API and MCP server (for scripts, tests and AI tools).
- `implementation/WEB.md`: page architecture, the `PCE_STApp` API, run loop,
  rendering, input and UI.
- `implementation/jsA8E_integration.md`: analysis of jsA8E's shell and the
  phase 2 plan.
- `implementation/LIBRARY.md`: plan for the disk library (step 3).
- `implementation/NEON_DECK.md`: the Neon Deck page, the main view (`web/index.html`); the
  classic view is `web/classic.html`.
- `requirements.md`: goal, scope, risks and open questions.

## Credits

- **Leonel Rivas**: project supervision.
- **Claude** (Anthropic), through Claude Code: programming.

The emulation core and the ROM are the work of their authors (PCE by Hampa Hug,
PCE.js by James Friend, EmuTOS by the EmuTOS team); see `NOTICE.md` for all
attributions.

## License

GNU GPL version 2 (see `COPYING` and `NOTICE.md`). It includes code from PCE
(Hampa Hug) and PCE.js (James Friend), and the EmuTOS ROM (`roms/emutos/`, GPL).
