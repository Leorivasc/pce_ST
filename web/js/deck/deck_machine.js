// Emulator bridge of the Neon Deck page (index.html).
//
// This file owns every DOM part of the deck page: the emulator screen canvas (laid over
// the p5 canvas), the physical keyboard, the mouse (Pointer Lock, and a trackpad mode for
// touch), file pickers, downloads, and the machine (PCE_STAppProxy). The Neon Deck panels
// (deck_panels.js) call the actions of window.PCE_STDeckMachine and read its state on
// every frame; they never call the machine directly for an action.
//
// The deck is a second page: it uses the same machine, ROM library, floppy library, hard
// disks, snapshot storage and preference keys as classic.html, so a setting made on one page
// applies on the other. classic.html keeps its logic in its DOM modules (js/app/*_ui.js);
// the parts of that logic the deck needs are repeated here without DOM, and those modules
// are not changed.
(function () {
  "use strict";

  const Logic = window.PCE_STDeckLogic;
  // The size of the canvas before the first frame; the ST's video size changes with the
  // resolution (app.getVideoSize()), the picture on the screen is always 4:3.
  const NATIVE_W = 640;
  const NATIVE_H = 400;
  const DRIVE_COUNT = 2;
  // The same preference keys as js/app/ui.js.
  const KEYS = Object.freeze({
    crt: "pce_st_crt_enabled", ram: "pce_st_ram_kb", monitor: "pce_st_monitor",
    romChoice: "pce_st_rom_choice", keyJoystick: "pce_st_key_joystick",
  });
  const RAM_OPTIONS = [
    { label: "512 KB", value: 512 },
    { label: "1 MB", value: 1024 },
    { label: "2 MB", value: 2048 },
    { label: "4 MB", value: 4096 },
  ];
  const DEFAULT_RAM_KB = 1024;
  // The free EmuTOS ROM of the repository: the machine starts with it when the user has
  // chosen no ROM of their own (as in ui.js).
  const ROM_URL = "../roms/emutos/etos192us.img";
  const DEFAULT_ROM_NAME = "EmuTOS";
  // The same quick slot as js/app/snapshot_ui.js.
  const SNAPSHOT_DB = "pce_st_snapshots";
  const SNAPSHOT_STORE = "slots";
  const SNAPSHOT_QUICK = "quick";
  const SNAPSHOT_EXTENSION = ".pcestsnap";
  const FLOPPY_ACCEPT = ".st,.stx,.msa,.prg,application/octet-stream";
  const ROM_ACCEPT = ".img,.rom,.bin,application/octet-stream";
  const SAVE_DELAY_MS = 1500;          // the ST's floppy writes go to the library after this
  const TAP_MAX_MS = 250;              // touch: a tap is a short touch...
  const TAP_MAX_MOVE_PX = 8;           // ...that barely moves
  const LONG_PRESS_MS = 500;           // touch: a long press is a right click
  const CLICK_HOLD_MS = 40;            // how long a synthetic click stays pressed
  // Physical keys that drive the joystick when the keyboard joystick is on (as in ui.js).
  const KEY_JOYSTICK = Object.freeze({ ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", ControlLeft: "fire" });

  const state = {
    app: null,
    library: null,
    booted: false,
    bootError: "",
    canvas: null,
    host: null,
    crtEnabled: false,
    ramKB: DEFAULT_RAM_KB,
    mono: true,
    romLabel: DEFAULT_ROM_NAME,
    romChoice: "",
    romNames: [],
    romFailure: "",
    keyJoystick: false,
    keyPad: { up: false, down: false, left: false, right: false, fire: false },
    joystickPanel: false,
    diskActivity: [{ at: 0, write: false }, { at: 0, write: false }],
    physicalKeys: new Set(),
    mouseButtons: 0,
    runPauseBusy: "",
    quickSnapshot: null,
    snapshotBusy: "",
    screenRect: null,
    renderW: 0,
    renderH: 0,
  };

  let romLibrary = null;
  let libraryReady = Promise.resolve();
  let logSink = null;
  let confirmFn = function () { return Promise.resolve(false); };
  const logQueue = [];

  // ---------------------------------------------------------------------
  // Log: entries wait in a queue until the deck installs its DATA FEED.

  function log(source, message, level) {
    const entry = { source: source, message: String(message), level: level || "info" };
    if (logSink) logSink(entry);
    else logQueue.push(entry);
  }

  function setLogSink(fn) {
    logSink = typeof fn === "function" ? fn : null;
    while (logSink && logQueue.length) logSink(logQueue.shift());
  }

  // The panels give the Neon Deck confirmation popup: fn(title, message) -> Promise<boolean>.
  function setConfirm(fn) {
    if (typeof fn === "function") confirmFn = fn;
  }

  function confirmAction(title, message) {
    return Promise.resolve(confirmFn(title, message)).then(function (ok) { return !!ok; });
  }

  function errorText(err, fallback) {
    return err && err.message ? err.message : String(err || fallback);
  }

  // ---------------------------------------------------------------------
  // Preferences shared with classic.html.

  function readPref(key) {
    try { return window.localStorage ? window.localStorage.getItem(key) : null; } catch (e) { return null; }
  }

  function writePref(key, value) {
    try { if (window.localStorage) window.localStorage.setItem(key, String(value)); } catch (e) { /* keep working without storage */ }
  }

  function readRamPref() {
    const kb = Number(readPref(KEYS.ram));
    return RAM_OPTIONS.some(function (o) { return o.value === kb; }) ? kb : DEFAULT_RAM_KB;
  }

  function readMonitorPref() {
    return readPref(KEYS.monitor) === "color" ? "color" : "mono";
  }

  function readUrlParam(name) {
    try { return new URLSearchParams(window.location.search).get(name); } catch (e) { return null; }
  }

  // ---------------------------------------------------------------------
  // Files: pickers and downloads.

  function pickFiles(accept, multiple) {
    return new Promise(function (resolve) {
      const input = document.createElement("input");
      input.type = "file";
      if (accept) input.accept = accept;
      input.multiple = !!multiple;
      input.style.display = "none";
      document.body.appendChild(input);
      input.addEventListener("change", function () {
        const files = Array.from(input.files || []);
        input.remove();
        resolve(files);
      });
      input.addEventListener("cancel", function () {
        input.remove();
        resolve([]);
      });
      input.click();
    });
  }

  function readFileBytes(file) {
    return file.arrayBuffer().then(function (buffer) { return new Uint8Array(buffer); });
  }

  function downloadBytes(bytes, name) {
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // ---------------------------------------------------------------------
  // Screen: a DOM canvas laid over the Neon Deck p5 canvas.

  function createScreen() {
    const container = document.getElementById("cnv");
    const host = document.createElement("div");
    host.id = "deckScreenHost";
    const canvas = document.createElement("canvas");
    canvas.id = "screen";
    canvas.width = NATIVE_W;
    canvas.height = NATIVE_H;
    canvas.tabIndex = 0;
    canvas.className = "crtEnabled";
    canvas.setAttribute("aria-label", "Atari ST display");
    host.appendChild(canvas);
    container.appendChild(host);
    state.host = host;
    state.canvas = canvas;
  }

  function isScreenFullscreen() {
    return !!state.host && document.fullscreenElement === state.host;
  }

  // Called by the deck on every frame with the display area in p5 canvas coordinates and
  // the deck rectangles drawn above it. null hides the screen. Styles change only when
  // the rectangle or the clip changes.
  function layoutScreen(rect, holes) {
    const host = state.host;
    const canvas = state.canvas;
    if (!host || !canvas) return;
    if (!rect && !isScreenFullscreen()) {
      if (host.style.display !== "none") host.style.display = "none";
      state.screenRect = null;
      return;
    }
    if (host.style.display === "none") host.style.display = "";

    let areaW;
    let areaH;
    if (isScreenFullscreen()) {
      if (state.screenRect !== "fullscreen") {
        state.screenRect = "fullscreen";
        host.style.left = "";
        host.style.top = "";
        host.style.width = "";
        host.style.height = "";
        host.style.clipPath = "";
      }
      areaW = window.innerWidth;
      areaH = window.innerHeight;
    } else {
      const clip = Logic.clipPathFor(rect, holes);
      const key = rect.x + ":" + rect.y + ":" + rect.w + ":" + rect.h + ":" + clip;
      if (state.screenRect !== key) {
        state.screenRect = key;
        host.style.left = rect.x + "px";
        host.style.top = rect.y + "px";
        host.style.width = rect.w + "px";
        host.style.height = rect.h + "px";
        host.style.clipPath = clip;
      }
      areaW = rect.w;
      areaH = rect.h;
    }

    const size = Logic.fitAspect(areaW, areaH, Logic.SCREEN_ASPECT);
    const nextW = size.w + "px";
    const nextH = size.h + "px";
    if (canvas.style.width !== nextW) canvas.style.width = nextW;
    if (canvas.style.height !== nextH) canvas.style.height = nextH;

    // The worker renders at the size on the screen, so the CRT filter works at the
    // display's real resolution (as resizeCrtCanvas in ui.js).
    const app = state.app;
    if (!app) return;
    const dpr = window.devicePixelRatio || 1;
    const video = app.getVideoSize();
    const targetW = Math.max(video.width || 320, Math.round(size.w * dpr));
    const targetH = Math.max(video.height || 200, Math.round(size.h * dpr));
    if (targetW === state.renderW && targetH === state.renderH) return;
    state.renderW = targetW;
    state.renderH = targetH;
    app.setRenderSize(targetW, targetH);
  }

  function focusScreen() {
    // Deferred so that a p5 mousedown default action cannot take the focus back.
    setTimeout(function () {
      if (state.canvas) state.canvas.focus({ preventScroll: true });
    }, 0);
  }

  function toggleScreenFullscreen() {
    if (!state.host) return;
    if (isScreenFullscreen()) {
      document.exitFullscreen().catch(function () { /* already out */ });
      return;
    }
    state.host.requestFullscreen().then(focusScreen).catch(function (err) {
      log("SCREEN", "Fullscreen refused: " + errorText(err, "unknown"), "warning");
    });
  }

  // ---------------------------------------------------------------------
  // Keyboard: the same codes ui.js sends (KeyboardEvent.code, see js/core/keymap.js).

  function onScreenKeyDown(e) {
    // Keep the p5 and Neon Deck text-field listeners away from the ST's keys.
    e.stopPropagation();
    if (e.key === "F11") {
      e.preventDefault();
      toggleScreenFullscreen();
      return;
    }
    const app = state.app;
    if (!app) return;
    if (state.keyJoystick && KEY_JOYSTICK[e.code]) {
      e.preventDefault();
      if (!e.repeat) {
        state.keyPad[KEY_JOYSTICK[e.code]] = true;
        app.joystick(Object.assign({}, state.keyPad));
      }
      return;
    }
    if (e.repeat || !window.PCE_STKeymap.pceKeyName(e.code)) return;
    e.preventDefault();
    state.physicalKeys.add(e.code);
    app.onKeyDown(e.code);
  }

  function onScreenKeyUp(e) {
    e.stopPropagation();
    const app = state.app;
    if (!app) return;
    if (state.keyJoystick && KEY_JOYSTICK[e.code]) {
      e.preventDefault();
      state.keyPad[KEY_JOYSTICK[e.code]] = false;
      app.joystick(Object.assign({}, state.keyPad));
      return;
    }
    if (!window.PCE_STKeymap.pceKeyName(e.code)) return;
    e.preventDefault();
    state.physicalKeys.delete(e.code);
    app.onKeyUp(e.code);
  }

  // Lets go of the physical keys, the keyboard joystick and the mouse buttons only. Keys
  // of the deck keyboard, pressed with the mouse, take the focus away from the screen and
  // must stay down.
  function releasePhysicalInput() {
    const app = state.app;
    if (!app) return;
    state.physicalKeys.forEach(function (code) { app.onKeyUp(code); });
    state.physicalKeys.clear();
    releaseKeyPad();
    if (state.mouseButtons) {
      state.mouseButtons = 0;
      app.mouse(0, 0, 0);
    }
  }

  // The deck keyboard: code is a KeyboardEvent.code value.
  function virtualKey(isDown, code) {
    const app = state.app;
    if (!app || !code) return;
    if (isDown) app.onKeyDown(code);
    else app.onKeyUp(code);
  }

  // ---------------------------------------------------------------------
  // Joystick (port 1): the keyboard joystick, the deck's on-screen joystick and physical
  // gamepads, as in ui.js. Joystick mode makes the machine read the stick instead of the
  // numeric keypad.

  function releaseKeyPad() {
    const pad = state.keyPad;
    const was = Object.keys(pad).some(function (k) { return pad[k]; });
    Object.keys(pad).forEach(function (k) { pad[k] = false; });
    if (was && state.app) state.app.joystick(Object.assign({}, pad));
  }

  // The arrow keys and Left Ctrl are the stick and the fire button while this is on. The
  // choice is shared with classic.html.
  function setKeyJoystick(on, remember) {
    state.keyJoystick = !!on;
    if (remember !== false) writePref(KEYS.keyJoystick, state.keyJoystick ? "1" : "0");
    if (!state.app) return;
    if (state.keyJoystick) state.app.setJoystickEnabled(true);
    else releaseKeyPad();
  }

  // The JOYSTICK panel is shown or hidden: joystick mode follows it (as the on-screen
  // joystick of classic.html does); hiding it lets go of the stick.
  function setJoystickPanel(visible) {
    state.joystickPanel = !!visible;
    const app = state.app;
    if (!app) return;
    if (!visible) app.joystick({ up: false, down: false, left: false, right: false, fire: false });
    app.setJoystickEnabled(state.joystickPanel || state.keyJoystick);
  }

  // The deck's on-screen joystick: pad is { up, down, left, right, fire }.
  function joystick(pad) {
    if (state.app) state.app.joystick(Object.assign({}, pad));
  }

  // A physical gamepad: using one switches joystick mode on (as in ui.js).
  function onGamepad(pad) {
    const app = state.app;
    if (!app) return;
    if ((pad.up || pad.down || pad.left || pad.right || pad.fire) && !app.getJoystickEnabled()) app.setJoystickEnabled(true);
    app.joystick(pad);
  }

  // ---------------------------------------------------------------------
  // Mouse: Pointer Lock (relative movement); the ST has two buttons.

  function pointerLocked() {
    return !!state.canvas && document.pointerLockElement === state.canvas;
  }

  function requestMouseCapture() {
    const app = state.app;
    if (!app || !app.isRunning() || pointerLocked()) return;
    const p = state.canvas.requestPointerLock({ unadjustedMovement: true });
    if (p && p.catch) p.catch(function () { state.canvas.requestPointerLock(); });
  }

  function toggleMouseCapture() {
    if (pointerLocked()) {
      document.exitPointerLock();
      return;
    }
    if (state.canvas) state.canvas.focus({ preventScroll: true });
    requestMouseCapture();
  }

  function installMouseEvents(canvas) {
    // The screen handles its own mouse and touch input: p5 listens on window and must not
    // see these events as clicks on the deck.
    ["mousedown", "mouseup", "click", "dblclick", "wheel", "contextmenu", "touchstart", "touchmove", "touchend"].forEach(function (name) {
      canvas.addEventListener(name, function (e) { e.stopPropagation(); }, { passive: name.indexOf("touch") < 0 && name !== "contextmenu" && name !== "wheel" });
    });
    canvas.addEventListener("contextmenu", function (e) { e.preventDefault(); });
    canvas.addEventListener("click", function (e) {
      canvas.focus({ preventScroll: true });
      if (e.pointerType === "touch") return;      // touch uses the trackpad mode below
      requestMouseCapture();
    });
    canvas.addEventListener("mousemove", function (e) {
      if (!pointerLocked()) return;
      e.stopPropagation();
      state.app.mouse(e.movementX, e.movementY, state.mouseButtons);
    });
    // Left and right are the ST's two buttons; the middle one is sent as well (as ui.js).
    function onButton(e, down) {
      if (!pointerLocked()) return;
      const bit = e.button === 0 ? 1 : e.button === 2 ? 2 : e.button === 1 ? 4 : 0;
      if (!bit) return;
      state.mouseButtons = down ? (state.mouseButtons | bit) : (state.mouseButtons & ~bit);
      e.preventDefault();
      state.app.mouse(0, 0, state.mouseButtons);
    }
    canvas.addEventListener("mousedown", function (e) { onButton(e, true); });
    canvas.addEventListener("mouseup", function (e) { onButton(e, false); });
    document.addEventListener("pointerlockchange", function () {
      if (pointerLocked()) return;
      if (state.mouseButtons && state.app) {
        state.mouseButtons = 0;
        state.app.mouse(0, 0, 0);
      }
    });

    // Touch: the screen works as a trackpad (drag moves, a short tap clicks, a long press
    // is a right click).
    const touch = { id: null, lastX: 0, lastY: 0, startX: 0, startY: 0, startTime: 0, moved: false, longTimer: 0, rightClicked: false };
    function ratio() {
      const rect = canvas.getBoundingClientRect();
      const video = state.app.getVideoSize();
      return { x: (video.width || 320) / Math.max(1, rect.width), y: (video.height || 200) / Math.max(1, rect.height) };
    }
    function syntheticClick(bit) {
      state.app.mouse(0, 0, bit);
      setTimeout(function () { state.app.mouse(0, 0, 0); }, CLICK_HOLD_MS);
    }
    canvas.addEventListener("pointerdown", function (e) {
      e.stopPropagation();
      if (e.pointerType !== "touch" || touch.id !== null || !state.app) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      Object.assign(touch, {
        id: e.pointerId, lastX: e.clientX, lastY: e.clientY, startX: e.clientX, startY: e.clientY,
        startTime: performance.now(), moved: false, rightClicked: false,
      });
      touch.longTimer = setTimeout(function () {
        if (touch.id !== null && !touch.moved) { touch.rightClicked = true; syntheticClick(2); }
      }, LONG_PRESS_MS);
    });
    canvas.addEventListener("pointermove", function (e) {
      if (e.pointerType !== "touch" || e.pointerId !== touch.id) return;
      e.preventDefault();
      e.stopPropagation();
      if (Math.hypot(e.clientX - touch.startX, e.clientY - touch.startY) > TAP_MAX_MOVE_PX) touch.moved = true;
      const r = ratio();
      state.app.mouse((e.clientX - touch.lastX) * r.x, (e.clientY - touch.lastY) * r.y, 0);
      touch.lastX = e.clientX;
      touch.lastY = e.clientY;
    });
    function endTouch(e) {
      if (e.pointerType !== "touch" || e.pointerId !== touch.id) return;
      e.stopPropagation();
      clearTimeout(touch.longTimer);
      const quick = performance.now() - touch.startTime < TAP_MAX_MS;
      if (e.type === "pointerup" && quick && !touch.moved && !touch.rightClicked) syntheticClick(1);
      touch.id = null;
    }
    canvas.addEventListener("pointerup", endTouch);
    canvas.addEventListener("pointercancel", endTouch);
  }

  // ---------------------------------------------------------------------
  // ROM: the user's own ROMs in the browser (PCE_STRomLibrary), as in ui.js.

  async function refreshRomNames() {
    if (!romLibrary) return;
    try {
      state.romNames = (await romLibrary.list()).map(function (record) { return record.name; });
    } catch (err) {
      state.romNames = [];
    }
    if (state.romNames.indexOf(state.romChoice) < 0) state.romChoice = "";
  }

  function rememberRomChoice(name) {
    state.romChoice = name;
    writePref(KEYS.romChoice, name);
  }

  function fetchDefaultRom() {
    return fetch(ROM_URL).then(function (resp) {
      if (!resp.ok) throw new Error("Could not load the system ROM (" + resp.status + ")");
      return resp.arrayBuffer();
    }).then(function (buffer) { return new Uint8Array(buffer); });
  }

  // The remembered ROM of the library, else EmuTOS (as in ui.js).
  async function loadInitialRom() {
    const saved = readPref(KEYS.romChoice) || "";
    if (saved) {
      const record = await romLibrary.get(saved).catch(function () { return null; });
      if (record) {
        state.romChoice = saved;
        state.romLabel = saved;
        return record.bytes;
      }
    }
    state.romLabel = DEFAULT_ROM_NAME;
    return fetchDefaultRom();
  }

  // Switches the machine to another ROM image and starts it.
  async function switchRom(bytes, label) {
    const app = state.app;
    state.romLabel = label;
    state.romFailure = "";
    await app.loadRom(bytes);
    await app.powerCycle();
    await runPauseRequest("start", function () { return app.start(); });
  }

  async function loadRomBytes(bytes, fileName) {
    if (bytes.length !== window.PCE_STRomLibrary.ROM_SIZE) {
      throw new Error("The ROM must be a 192K image (" + fileName + " is " + bytes.length + " bytes).");
    }
    const name = fileName.replace(/\.[^.]*$/, "") || fileName;
    await romLibrary.put(name, bytes).catch(function (err) {
      log("ROM", "Could not keep the ROM in this browser: " + errorText(err, "unknown"), "warning");
    });
    rememberRomChoice(name);
    await switchRom(bytes, name);
    await refreshRomNames();
    log("ROM", "Loaded " + name);
  }

  async function pickRom() {
    const files = await pickFiles(ROM_ACCEPT, false);
    if (!files.length || !state.app) return;
    try {
      await loadRomBytes(await readFileBytes(files[0]), files[0].name);
    } catch (err) {
      state.romFailure = errorText(err, "The ROM could not be loaded");
      log("ROM", state.romFailure, "error");
    }
  }

  // name "" is EmuTOS.
  async function chooseRom(name) {
    if (!state.app || name === state.romChoice) return;
    try {
      if (name) {
        const record = await romLibrary.get(name);
        if (!record) throw new Error("The ROM " + name + " is not in the library.");
        rememberRomChoice(name);
        await switchRom(record.bytes, name);
      } else {
        rememberRomChoice("");
        await switchRom(await fetchDefaultRom(), DEFAULT_ROM_NAME);
      }
      log("ROM", "Switched to " + (name || DEFAULT_ROM_NAME));
    } catch (err) {
      state.romFailure = errorText(err, "The ROM could not be loaded");
      log("ROM", state.romFailure, "error");
    }
    await refreshRomNames();
  }

  // Removes the chosen ROM from this browser and goes back to EmuTOS (as in ui.js).
  async function removeRom() {
    const name = state.romChoice;
    if (!name || !romLibrary) return;
    try {
      await romLibrary.remove(name);
      log("ROM", "Removed " + name + " from this browser");
    } catch (err) {
      log("ROM", "Could not remove " + name + ": " + errorText(err, "unknown"), "error");
    }
    await chooseRom("");
  }

  // ---------------------------------------------------------------------
  // Run control and toggles.

  function runPauseRequest(action, request) {
    state.runPauseBusy = action;
    return Promise.resolve().then(request).catch(function (err) {
      log("MACHINE", "Could not " + action + ": " + errorText(err, "unknown"), "error");
    }).finally(function () {
      state.runPauseBusy = "";
    });
  }

  function runPause() {
    const app = state.app;
    if (!app || state.runPauseBusy || !app.isReady()) return;
    if (app.isRunning()) {
      runPauseRequest("pause", function () { return app.pause(); }).then(function () { log("MACHINE", "Paused"); });
    } else {
      runPauseRequest("start", function () { return app.start(); }).then(function () { log("MACHINE", "Running"); });
      focusScreen();
    }
  }

  function powerCycle() {
    const app = state.app;
    if (!app || state.runPauseBusy || !app.hasRom()) return;
    runPauseRequest("start", function () { return app.powerCycle(); }).then(function () { log("MACHINE", "Restarted (power cycle)"); });
    focusScreen();
  }

  function ramLabel(kb) {
    return kb < 1024 ? kb + " KB" : (kb / 1024) + " MB";
  }

  // Hardware choices restart the machine with the new monitor and memory, as in ui.js.
  function applyHardware(message) {
    writePref(KEYS.monitor, state.mono ? "mono" : "color");
    writePref(KEYS.ram, state.ramKB);
    const app = state.app;
    const config = { mono: state.mono, ramKB: state.ramKB };
    runPauseRequest("start", function () { return app.configure(config); }).then(function () {
      log("MACHINE", message + ": the machine restarted");
    });
  }

  function setRamKB(value) {
    const kb = Number(value);
    if (!RAM_OPTIONS.some(function (o) { return o.value === kb; }) || kb === state.ramKB || !state.app) return;
    state.ramKB = kb;
    applyHardware("Memory " + ramLabel(kb));
  }

  // true: the monochrome monitor (high resolution); false: the color monitor.
  function setMonitor(mono) {
    if (!!mono === state.mono || !state.app) return;
    state.mono = !!mono;
    applyHardware((state.mono ? "Monochrome" : "Color") + " monitor");
  }

  function setTurbo(on) {
    if (state.app) state.app.setTurbo(!!on);
  }

  function setAudioEnabled(on) {
    if (state.app) state.app.setAudioEnabled(!!on);
  }

  function setCrtEnabled(on) {
    state.crtEnabled = !!on;
    writePref(KEYS.crt, state.crtEnabled);
    if (state.app) state.app.setCrtEnabled(state.crtEnabled);
    if (state.canvas) state.canvas.classList.toggle("crtDisabled", !state.crtEnabled);
  }

  // A short line for the screen footer.
  function statusText() {
    const app = state.app;
    if (state.bootError) return "ERROR: " + state.bootError;
    if (!app) return "STARTING";
    if (state.romFailure) return "ROM: " + state.romFailure;
    if (!app.hasRom()) return "NO ROM: LOAD A TOS OR EMUTOS ROM (192K) IN MEDIA";
    if (!app.isReady()) return "STARTING";
    const stats = app.getStats();
    const speed = stats && app.isRunning() ? "  " + stats.fps.toFixed(0) + " FPS  " + stats.speed.toFixed(2) + "X" : "";
    const video = app.getVideoSize();
    const size = video.width ? "  " + video.width + "X" + video.height : "";
    return (app.isRunning() ? "RUNNING" : "PAUSED") + speed + size + "  " + ramLabel(state.ramKB) + "  " + (state.mono ? "MONO" : "COLOR");
  }

  // ---------------------------------------------------------------------
  // Floppies and the floppy library. The same rules as ui.js: the image index of a floppy
  // in a drive is the drive number (0 = A:, 1 = B:). The ST has no eject lock: the page
  // takes a floppy out or puts another one in at any time.

  const mountedIds = [null, null];     // library entry in each drive

  function driveName(slot) {
    return slot === 1 ? "B:" : "A:";
  }

  function createLibrary(app) {
    const library = window.PCE_STDiskLibrary.createApi().create({
      mountDisk: async function (bytes, name, slot, details) {
        const result = await app.mountFloppy(slot, bytes, name);
        if (!result || !result.ok) throw new Error("The ST cannot use " + name + " (not a floppy image it can read)");
        mountedIds[slot] = details && details.diskLibraryId || null;
        return { imageIndex: slot, deviceSlot: slot };
      },
      unmountDisk: function (slot) {
        mountedIds[slot] = null;
        return app.unmountFloppy(slot);
      },
      getMountedDiskForDeviceSlot: function (slot) {
        return mountedIds[slot] ? { libraryId: mountedIds[slot], imageIndex: slot } : null;
      },
      getDiskImageBytes: async function (imageIndex) {
        const floppy = await app.flushFloppy(imageIndex);
        return floppy ? floppy.bytes : null;
      },
    });
    state.library = library;
    window.PCE_ST_LIBRARY = library;
    // Floppies that were in the drives last time go back in.
    libraryReady = library.init().then(function () { return library.restoreMounts(); }).catch(function (err) {
      log("LIBRARY", "The floppy library is unavailable: " + errorText(err, "unknown"), "error");
    });
    // The ST's writes flow back into the library a moment after they happen.
    const syncTimers = [0, 0];
    app.onStateChange(function (machineState) {
      [0, 1].forEach(function (slot) {
        const floppy = machineState.floppies && machineState.floppies[slot];
        if (!floppy || !floppy.modified || syncTimers[slot] || !library.isReady()) return;
        syncTimers[slot] = setTimeout(function () {
          syncTimers[slot] = 0;
          library.onDiskMediaChanged(slot).catch(function (err) {
            log("LIBRARY", "Could not save the floppy: " + errorText(err, "unknown"), "error");
          });
        }, SAVE_DELAY_MS);
      });
    });
    // The drive lights follow the floppy controller.
    app.onDiskActivity(function (activity) {
      const slot = activity && activity.deviceSlot | 0;
      if (slot !== 0 && slot !== 1) return;
      state.diskActivity[slot] = { at: performance.now(), write: activity.operation === "write" };
    });
    window.addEventListener("pagehide", function () {
      // Best effort: pull the ST's last writes into the pending changes.
      [0, 1].forEach(function (slot) { if (app.hasMountedFloppy(slot)) library.onDiskMediaChanged(slot); });
    });
    return library;
  }

  // "read", "write" or "" for a drive light: lit for 120 ms after an access.
  function driveActivity(slot) {
    const a = state.diskActivity[slot];
    return a && performance.now() - a.at < 120 ? (a.write ? "write" : "read") : "";
  }

  function floppyInfo(slot) {
    const app = state.app;
    return app ? app.getFloppyInfo(slot) || null : null;
  }

  // Adds the floppy to the library's top folder (a new revision when an entry with the same
  // name is there) and inserts it. slot: a drive, or -1 for the first empty drive (A: when
  // both have a floppy).
  async function insertFloppyBytes(name, bytes, slot) {
    let converted;
    try {
      converted = window.PCE_STImage.toLibraryFile(name, bytes);
    } catch (err) {
      throw new Error("The ST cannot use " + name + " (" + errorText(err, "").replace(name + ": ", "") + ")");
    }
    await libraryReady;
    const library = state.library;
    const app = state.app;
    let drive = slot;
    if (drive < 0) drive = !app.hasMountedFloppy(0) ? 0 : !app.hasMountedFloppy(1) ? 1 : 0;
    let info;
    try {
      info = await library.addFile(converted.name, converted.bytes, "root");
    } catch (err) {
      if (!err || err.code !== "disk_library_duplicate") throw err;
      const same = library.listFiles("root").filter(function (f) { return f.name.toUpperCase() === converted.name.toUpperCase(); })[0];
      info = await library.replaceFile(same.id, converted.name, converted.bytes);
    }
    await library.mountFile(info.id, drive);
    log("MEDIA", "Inserted " + converted.name + " in " + driveName(drive) +
      (/\.stx$/i.test(converted.name) ? " (Pasti image: read-only, changes are not saved)" : ""));
  }

  async function openFloppy(slot) {
    const files = await pickFiles(FLOPPY_ACCEPT, false);
    if (!files.length || !state.app) return;
    try {
      await insertFloppyBytes(files[0].name, await readFileBytes(files[0]), slot);
    } catch (err) {
      log("MEDIA", errorText(err, "The floppy could not be inserted"), "error");
    }
    focusScreen();
  }

  // Downloads the floppy in the drive with the ST's changes, as a .st file (a Pasti .stx
  // image is read-only and is downloaded as it is), as in ui.js.
  async function saveFloppy(slot) {
    const app = state.app;
    if (!app) return;
    try {
      const floppy = app.hasMountedFloppy(slot) ? await app.flushFloppy(slot) : null;
      if (!floppy) {
        log("MEDIA", "Drive " + driveName(slot) + " is empty", "warning");
        return;
      }
      const name = /\.stx$/i.test(floppy.name) ? floppy.name : floppy.name.replace(/\.[^.]*$/, "") + ".st";
      downloadBytes(floppy.bytes, name);
      log("MEDIA", "Saved " + name);
    } catch (err) {
      log("MEDIA", "Could not save the floppy: " + errorText(err, "unknown"), "error");
    }
  }

  function canSaveFloppy(slot) {
    return !!floppyInfo(slot);
  }

  // Takes the floppy out of the drive (it stays in the library).
  async function ejectFloppy(slot) {
    const id = mountedIds[slot];
    try {
      if (id) await state.library.unmountFile(id);
      else if (state.app && state.app.hasMountedFloppy(slot)) await state.app.unmountFloppy(slot);
      else return;
      log("MEDIA", "Took the floppy out of " + driveName(slot));
    } catch (err) {
      log("MEDIA", "Could not take the floppy out: " + errorText(err, "unknown"), "error");
    }
  }

  // ---- library actions for the FLOPPY LIBRARY panel ----

  function getLibrary() {
    return state.library;
  }

  function libraryCall(method) {
    const library = state.library;
    const args = Array.prototype.slice.call(arguments, 1);
    if (!library || typeof library[method] !== "function") return null;
    return library[method].apply(library, args);
  }

  function libraryAction(promise, success) {
    if (promise === null) {
      log("LIBRARY", "The library is not ready", "error");
      return Promise.resolve();
    }
    return Promise.resolve(promise).then(function () {
      if (success) log("LIBRARY", success);
    }).catch(function (err) {
      log("LIBRARY", errorText(err, "Library operation failed"), "error");
    });
  }

  function listLibraryFiles(folderId) {
    return libraryCall("listFiles", folderId || "root") || [];
  }

  function listLibraryFolders(parentId) {
    return libraryCall("listFolders", parentId || "root") || [];
  }

  function getLibraryFolderPath(id) {
    return libraryCall("getFolderPath", id || "root") || [{ id: "root", name: "Library" }];
  }

  function getLibraryFolder(id) {
    return libraryCall("getFolder", id || "root");
  }

  // Adds files to a folder (.msa becomes .st, see js/core/st_image.js). A file whose name
  // is in the folder already replaces it after a confirmation.
  async function addLibraryBytes(name, bytes, folderId) {
    const library = state.library;
    if (!library) return;
    const converted = window.PCE_STImage.toLibraryFile(name, bytes);
    const folder = folderId || "root";
    const existing = library.listFiles(folder).find(function (f) { return f.name.toUpperCase() === converted.name.toUpperCase(); });
    if (existing) {
      if (!(await confirmAction("REPLACE", "Replace " + existing.name + " in this folder?"))) return;
      await library.replaceFile(existing.id, converted.name, converted.bytes);
      log("LIBRARY", "Replaced " + converted.name);
      return;
    }
    await library.addFile(converted.name, converted.bytes, folder);
    log("LIBRARY", "Added " + converted.name + (/\.stx$/i.test(converted.name) ? " (Pasti image: read-only, changes are not saved)" : ""));
  }

  async function addLibraryFiles(folderId) {
    const files = await pickFiles(FLOPPY_ACCEPT, true);
    for (const file of files) {
      try {
        await addLibraryBytes(file.name, await readFileBytes(file), folderId);
      } catch (err) {
        log("LIBRARY", "Could not add " + file.name + ": " + errorText(err, "unknown"), "error");
      }
    }
  }

  function createBlankFloppy(name, folderId) {
    return libraryAction(libraryCall("createBlankFloppy", name || "", folderId || "root"),
      "Created a blank, formatted floppy");
  }

  function mountLibraryFile(info, slot) {
    if (!info) return Promise.resolve();
    return libraryAction(libraryCall("mountFile", info.id, slot), "Inserted " + info.name + " in " + driveName(slot));
  }

  function unmountLibraryFile(info) {
    if (!info) return Promise.resolve();
    return libraryAction(libraryCall("unmountFile", info.id), "Took out " + info.name);
  }

  function deleteLibraryFile(info) {
    if (!info) return Promise.resolve();
    return libraryAction(libraryCall("deleteFile", info.id), "Moved " + info.name + " to the trash");
  }

  function readLibraryBytes(info) {
    const pending = info ? libraryCall("downloadFile", info.id) : null;
    if (!pending) return Promise.resolve(new Uint8Array(0));
    return Promise.resolve(pending).then(function (result) {
      return new Uint8Array(result.buffer || result.bytes || 0);
    });
  }

  function downloadLibraryFile(info) {
    if (!info) return Promise.resolve();
    return readLibraryBytes(info).then(function (bytes) {
      downloadBytes(bytes, info.name);
    }).catch(function (err) {
      log("LIBRARY", "Download failed: " + errorText(err, "unknown"), "error");
    });
  }

  function createLibraryFolder(name, parentId) {
    return libraryAction(libraryCall("createFolder", name, parentId || "root"), "Created folder " + name);
  }

  function renameLibraryFolder(folder, name) {
    return libraryAction(libraryCall("renameFolder", folder.id, name), "Renamed folder to " + name);
  }

  // The library can add the extension, so the message uses the name it gives back.
  function renameLibraryFile(info, name) {
    const pending = libraryCall("renameFile", info.id, name);
    if (pending === null) return libraryAction(null);
    return libraryAction(Promise.resolve(pending).then(function (result) {
      log("LIBRARY", "Renamed " + info.name + " to " + (result && result.name ? result.name : String(name).trim()));
    }));
  }

  function deleteLibraryFolder(folder) {
    return libraryAction(libraryCall("deleteFolder", folder.id), "Deleted folder " + folder.name);
  }

  function moveLibraryFile(info, folderId) {
    return libraryAction(libraryCall("moveFile", info.id, folderId || "root"), "Moved " + info.name);
  }

  function listLibraryTrash() {
    return libraryCall("listTrash") || [];
  }

  function restoreLibraryTrash(entry) {
    return libraryAction(libraryCall("restoreTrash", entry.id), "Restored " + entry.name);
  }

  function purgeLibraryTrash(entry) {
    return libraryAction(libraryCall("purgeTrash", entry.id), "Purged " + entry.name);
  }

  // The package of an export: the worker proxy gives it as bytes (Uint8Array), the
  // library on the main thread as an ArrayBuffer (buffer). Without this a main-thread
  // export downloaded the text "undefined".
  function packageBytes(result) {
    if (result && result.bytes) return result.bytes;
    if (result && result.buffer) return new Uint8Array(result.buffer);
    throw new Error("the library export gave no data");
  }

  // Package export and import use the same .pcest format as classic.html.
  function exportLibrary(workspaceOnly) {
    const method = workspaceOnly ? "exportWorkspacePackage" : "exportPackage";
    const fileName = workspaceOnly ? "workspace.pcest" : "library.pcest";
    const pending = libraryCall(method, { fileName: fileName });
    if (!pending) {
      log("LIBRARY", "Package export is unavailable", "error");
      return Promise.resolve();
    }
    log("LIBRARY", "Exporting " + fileName + "...");
    return Promise.resolve(pending).then(function (result) {
      downloadBytes(packageBytes(result), result.fileName || fileName);
      log("LIBRARY", "Exported " + (result.fileName || fileName));
    }).catch(function (err) {
      log("LIBRARY", "Export failed: " + errorText(err, "unknown"), "error");
    });
  }

  async function importLibrary() {
    const library = state.library;
    if (!library || typeof library.importPackage !== "function") {
      log("LIBRARY", "Package import is unavailable", "error");
      return;
    }
    const files = await pickFiles(".pcest,application/zip,application/octet-stream", false);
    if (!files.length) return;
    try {
      const bytes = await readFileBytes(files[0]);
      const preview = await library.previewImport(new Uint8Array(bytes).buffer, {});
      const sum = (preview && preview.summary) || {};
      const message = "Add " + (sum.added || 0) + " entries, skip " + (sum.duplicates || 0) +
        " duplicates, keep " + (sum.conflicts || 0) + " conflict(s). Folders " +
        (sum.foldersAdded || 0) + ", drives " + (sum.mounts || 0) + "." +
        (preview && preview.warning ? " " + preview.warning : "");
      if (!(await confirmAction("IMPORT", message))) {
        log("LIBRARY", "Import canceled");
        return;
      }
      const result = await library.importPackage(new Uint8Array(bytes).buffer, {});
      log("LIBRARY", "Imported " + ((result && result.summary && result.summary.added) || 0) + " entries");
    } catch (err) {
      log("LIBRARY", "Import failed: " + errorText(err, "unknown"), "error");
    }
  }

  // ---------------------------------------------------------------------
  // Snapshots: the same IndexedDB quick slot and file format as js/app/snapshot_ui.js.

  function openSnapshotDb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error("IndexedDB is unavailable"));
        return;
      }
      const request = indexedDB.open(SNAPSHOT_DB, 1);
      request.onupgradeneeded = function () {
        if (!request.result.objectStoreNames.contains(SNAPSHOT_STORE)) request.result.createObjectStore(SNAPSHOT_STORE, { keyPath: "id" });
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error("Could not open snapshot storage")); };
    });
  }

  function withSnapshotStore(mode, action) {
    return openSnapshotDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction(SNAPSHOT_STORE, mode);
        const request = action(tx.objectStore(SNAPSHOT_STORE));
        tx.oncomplete = function () { db.close(); resolve(request ? request.result : undefined); };
        tx.onerror = tx.onabort = function () { db.close(); reject(tx.error || new Error("Snapshot storage failed")); };
      });
    });
  }

  function refreshQuickSnapshot() {
    return withSnapshotStore("readonly", function (store) { return store.get(SNAPSHOT_QUICK); }).then(function (record) {
      state.quickSnapshot = record ? { meta: record.meta, size: record.bytes.length } : null;
    }).catch(function () {
      state.quickSnapshot = null;
    });
  }

  function snapshotExportName(time) {
    const d = new Date(time);
    const p = function (n) { return String(n).padStart(2, "0"); };
    return "PCE_ST-" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + SNAPSHOT_EXTENSION;
  }

  async function captureSnapshot() {
    const snap = await state.app.saveSnapshot();
    return window.PCE_STSnapshot.encode({ config: snap.config, romLabel: state.romLabel, memory: snap.memory, floppies: snap.floppies });
  }

  async function restoreSnapshot(bytes) {
    const decoded = await window.PCE_STSnapshot.decode(bytes);
    if (decoded.meta.romLabel && decoded.meta.romLabel !== state.romLabel) {
      throw new Error("This snapshot needs the ROM \"" + decoded.meta.romLabel + "\" (the current ROM is \"" + state.romLabel + "\"). Choose that ROM first.");
    }
    await state.app.loadSnapshot(decoded.snapshot);
    // A snapshot holds the floppies that were in the drives; after a restore no library
    // entry is in a drive.
    const config = decoded.snapshot.config;
    if (config && config.ramKB) state.ramKB = config.ramKB;
    if (config) state.mono = config.mono !== false;
    mountedIds[0] = mountedIds[1] = null;
    if (state.library) state.library.reconcileMounts().catch(function () { /* the panel follows the next change */ });
  }

  function snapshotTask(label, work) {
    if (state.snapshotBusy || !state.app) return Promise.resolve();
    state.snapshotBusy = label;
    return Promise.resolve().then(work).catch(function (err) {
      log("SNAPSHOT", errorText(err, "Snapshot failed"), "error");
    }).finally(function () {
      state.snapshotBusy = "";
    });
  }

  function quickSave() {
    return snapshotTask("SAVING", async function () {
      const bytes = await captureSnapshot();
      const meta = window.PCE_STSnapshot.readMeta(bytes).meta;
      await withSnapshotStore("readwrite", function (store) { return store.put({ id: SNAPSHOT_QUICK, meta: meta, bytes: bytes }); });
      await refreshQuickSnapshot();
      log("SNAPSHOT", "Snapshot saved in the quick slot (" + Logic.formatSize(bytes.length) + ")");
    });
  }

  function quickLoad() {
    return snapshotTask("RESTORING", async function () {
      const record = await withSnapshotStore("readonly", function (store) { return store.get(SNAPSHOT_QUICK); });
      if (!record) throw new Error("The quick slot is empty.");
      await restoreSnapshot(record.bytes);
      log("SNAPSHOT", "Snapshot restored");
      focusScreen();
    });
  }

  function exportSnapshot() {
    return snapshotTask("EXPORTING", async function () {
      const bytes = await captureSnapshot();
      downloadBytes(bytes, snapshotExportName(Date.now()));
      log("SNAPSHOT", "Snapshot exported");
    });
  }

  async function importSnapshot() {
    const files = await pickFiles(SNAPSHOT_EXTENSION + ",application/octet-stream", false);
    if (!files.length) return;
    await snapshotTask("IMPORTING", async function () {
      await restoreSnapshot(await readFileBytes(files[0]));
      log("SNAPSHOT", "Snapshot " + files[0].name + " restored");
      focusScreen();
    });
  }

  // ---------------------------------------------------------------------
  // File drops. The panels set a resolver that maps a client point to
  // { kind: "screen" | "library" | "harddisks", folderId }, or null to ignore the drop.

  let dropResolver = null;

  function setDropResolver(resolver) {
    dropResolver = resolver;
  }

  function resolveDropTarget(clientX, clientY) {
    if (document.fullscreenElement) return { kind: "screen" };
    return dropResolver ? dropResolver(clientX, clientY) : { kind: "screen" };
  }

  // On the screen: a 192 KB file is a ROM, any other file a floppy for a free drive. On the
  // library: floppies for its open folder. On the hard disks: images for their library.
  async function dropFiles(files, clientX, clientY) {
    const target = resolveDropTarget(clientX, clientY);
    if (!target || !files.length || !state.app) return;
    try {
      if (target.kind === "library") {
        for (const file of files) await addLibraryBytes(file.name, await readFileBytes(file), target.folderId);
        return;
      }
      if (target.kind === "harddisks") {
        for (const file of files) await window.PCE_STDeckHardDisks.addImage(file.name, await readFileBytes(file));
        return;
      }
      const file = files[0];
      const bytes = await readFileBytes(file);
      if (bytes.length === window.PCE_STRomLibrary.ROM_SIZE) {
        await loadRomBytes(bytes, file.name);
        return;
      }
      await insertFloppyBytes(file.name, bytes, -1);
      focusScreen();
    } catch (err) {
      log("MEDIA", "Drop failed: " + errorText(err, "unknown"), "error");
    }
  }

  // ---------------------------------------------------------------------
  // Boot.

  function installScreenEvents() {
    const canvas = state.canvas;
    canvas.addEventListener("keydown", onScreenKeyDown);
    canvas.addEventListener("keyup", onScreenKeyUp);
    canvas.addEventListener("keypress", function (e) { e.stopPropagation(); });
    canvas.addEventListener("blur", releasePhysicalInput);
    window.addEventListener("blur", releasePhysicalInput);
    installMouseEvents(canvas);
    // Drops land on the deck canvas, so the target comes from the panel under the
    // pointer (see setDropResolver), not from DOM drop zones.
    document.addEventListener("dragover", function (e) {
      e.preventDefault();
      const target = resolveDropTarget(e.clientX, e.clientY);
      state.host.classList.toggle("dragOver", !!target && target.kind === "screen");
    });
    document.addEventListener("dragleave", function (e) {
      if (!e.relatedTarget) state.host.classList.remove("dragOver");
    });
    document.addEventListener("drop", function (e) {
      e.preventDefault();
      state.host.classList.remove("dragOver");
      dropFiles(Array.from(e.dataTransfer ? e.dataTransfer.files : []), e.clientX, e.clientY);
    });
    document.addEventListener("fullscreenchange", function () {
      state.screenRect = null;
      state.renderW = state.renderH = 0;
    });
  }

  async function boot() {
    // The CRT filter is off by default; "?crt=0" or "?crt=1" overrides the stored choice for
    // this session, as on classic.html.
    const urlCrt = readUrlParam("crt");
    state.crtEnabled = urlCrt === "0" ? false : urlCrt === "1" ? true : readPref(KEYS.crt) === "true";
    state.ramKB = readRamPref();
    state.mono = readMonitorPref() === "mono";
    state.keyJoystick = readPref(KEYS.keyJoystick) === "1";
    createScreen();
    installScreenEvents();
    let app;
    try {
      romLibrary = window.PCE_STRomLibrary.create();
      let rom = null;
      try {
        rom = await loadInitialRom();
      } catch (err) {
        state.romFailure = errorText(err, "The ROM could not be loaded");
        log("ROM", state.romFailure, "error");
      }
      app = window.PCE_STAppProxy.create({
        canvas: state.canvas,
        rom: rom,
        config: { model: "st", mono: state.mono, ramKB: state.ramKB },
        crtEnabled: state.crtEnabled,
        audioEnabled: true,
        turbo: false,
      });
    } catch (err) {
      state.bootError = errorText(err, "The emulator could not start");
      log("MACHINE", state.bootError, "error");
      return;
    }
    state.app = app;
    window.PCE_ST_APP = app;
    state.canvas.classList.toggle("crtDisabled", !state.crtEnabled);
    app.onError(function (message) {
      state.romFailure = message;
      log("MACHINE", message, "error");
    });
    app.onLog(function (text) { log("CORE", text); });
    createLibrary(app);
    const hdLibrary = window.PCE_STHardDiskLibrary.create();
    window.PCE_ST_HD_LIBRARY = hdLibrary;
    window.PCE_STDeckHardDisks.attach({
      app: app,
      library: hdLibrary,
      log: log,
      confirm: confirmAction,
      pickFiles: pickFiles,
      readFileBytes: readFileBytes,
      downloadBytes: downloadBytes,
    });
    if (window.PCE_STGamepad) window.PCE_STGamepad.install(onGamepad);
    setKeyJoystick(state.keyJoystick, false);
    window.addEventListener("beforeunload", function () { app.dispose(); });
    state.booted = true;
    log("MACHINE", "Emulator created (worker, " + ramLabel(state.ramKB) + ", " + (state.mono ? "monochrome" : "color") + " monitor, ROM " + state.romLabel + ")");
    refreshRomNames();
    refreshQuickSnapshot();
    try {
      await app.ready;
      await window.PCE_STDeckHardDisks.restoreMounts().catch(function (err) {
        log("HARD DISK", "Hard disks unavailable: " + errorText(err, "unknown"), "error");
      });
      if (app.hasRom()) {
        await runPauseRequest("start", function () { return app.start(); });
      } else {
        log("ROM", "No ROM. Load a TOS or EmuTOS ROM image (192K) in the MEDIA panel, or drop it on the screen.", "warning");
      }
    } catch (err) {
      state.romFailure = errorText(err, "The machine could not start");
      log("MACHINE", state.romFailure, "error");
    }
  }

  window.PCE_STDeckMachine = {
    NATIVE_W: NATIVE_W,
    NATIVE_H: NATIVE_H,
    DRIVE_COUNT: DRIVE_COUNT,
    RAM_OPTIONS: RAM_OPTIONS,
    DEFAULT_ROM_NAME: DEFAULT_ROM_NAME,
    ramLabel: ramLabel,
    state: state,
    app: function () { return state.app; },
    log: log,
    setLogSink: setLogSink,
    setConfirm: setConfirm,
    downloadBytes: downloadBytes,
    setDropResolver: setDropResolver,
    dropFiles: dropFiles,
    statusText: statusText,
    // Screen and input
    layoutScreen: layoutScreen,
    focusScreen: focusScreen,
    toggleScreenFullscreen: toggleScreenFullscreen,
    isScreenFullscreen: isScreenFullscreen,
    virtualKey: virtualKey,
    toggleMouseCapture: toggleMouseCapture,
    isMouseCaptured: pointerLocked,
    setKeyJoystick: setKeyJoystick,
    setJoystickPanel: setJoystickPanel,
    joystick: joystick,
    // Machine
    runPause: runPause,
    powerCycle: powerCycle,
    setRamKB: setRamKB,
    setMonitor: setMonitor,
    setTurbo: setTurbo,
    setAudioEnabled: setAudioEnabled,
    setCrtEnabled: setCrtEnabled,
    // ROM
    pickRom: pickRom,
    chooseRom: chooseRom,
    removeRom: removeRom,
    // Floppies
    driveName: driveName,
    floppyInfo: floppyInfo,
    driveActivity: driveActivity,
    openFloppy: openFloppy,
    saveFloppy: saveFloppy,
    canSaveFloppy: canSaveFloppy,
    ejectFloppy: ejectFloppy,
    // Floppy library
    getLibrary: getLibrary,
    listLibraryFiles: listLibraryFiles,
    listLibraryFolders: listLibraryFolders,
    getLibraryFolderPath: getLibraryFolderPath,
    getLibraryFolder: getLibraryFolder,
    addLibraryFiles: addLibraryFiles,
    createBlankFloppy: createBlankFloppy,
    mountLibraryFile: mountLibraryFile,
    unmountLibraryFile: unmountLibraryFile,
    deleteLibraryFile: deleteLibraryFile,
    downloadLibraryFile: downloadLibraryFile,
    readLibraryBytes: readLibraryBytes,
    createLibraryFolder: createLibraryFolder,
    renameLibraryFolder: renameLibraryFolder,
    renameLibraryFile: renameLibraryFile,
    deleteLibraryFolder: deleteLibraryFolder,
    moveLibraryFile: moveLibraryFile,
    listLibraryTrash: listLibraryTrash,
    restoreLibraryTrash: restoreLibraryTrash,
    purgeLibraryTrash: purgeLibraryTrash,
    exportLibrary: exportLibrary,
    importLibrary: importLibrary,
    // Snapshots
    quickSave: quickSave,
    quickLoad: quickLoad,
    exportSnapshot: exportSnapshot,
    importSnapshot: importSnapshot,
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
