"use strict";
// Tests of web/classic.html (the classic view) in a real (headless) Chrome.
//
// Usage:  node tests/browser/browser.test.js [--only=text]
// Requirements: scripts/build-core.sh already run and Chrome/Chromium installed
// (or CHROME=/path/to/browser). It starts its own server on a free port.
//
// The page exposes the machine as window.PCE_ST_APP (the proxy from
// js/core/app_proxy.js). The video is drawn on the worker's OffscreenCanvas and
// cannot be read from the main thread, so tests read it with
// PCE_ST_APP.captureScreenshot().

const assert = require("assert");
const path = require("path");
const fs = require("fs");
const { start } = require("../../scripts/serve.js");
const { launch } = require("./cdp.js");
const { makeBlankST, listRoot } = require("../core/stimage.js");
const { stFromToStx } = require("../core/stximage.js");

const OUT = path.join(__dirname, "..", "..", "build", "out");
const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

let base = "";
let chrome = null;

// In-page helpers: screenshots and comparisons without moving the whole buffer out.
const PAGE_HELPERS = `
  window.__shot = async function () { window.__last = await PCE_ST_APP.captureScreenshot(); return [window.__last.width, window.__last.height]; };
  window.__dark = function (x0, y0, x1, y1) {
    const s = window.__last; let n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (s.rgb[(y * s.width + x) * 3] < 128) n++;
    return n;
  };
  window.__mark = function () { window.__ref = window.__last; };
  window.__diff = function (x0, y0, x1, y1) {
    const a = window.__ref, b = window.__last; let n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * a.width + x) * 3; if (a.rgb[i] !== b.rgb[i]) n++; }
    return n;
  };
  window.__click = function (id) { document.getElementById(id).click(); return true; };
  window.__select = function (id, value) { var s = document.getElementById(id); s.value = value; s.dispatchEvent(new Event('change')); return true; };
  window.__psg = function (reg, val) { PCE_ST_APP.writeMemory(0xff8800, [reg]); PCE_ST_APP.writeMemory(0xff8802, [val]); };
  true;
`;

// Pages open with the CRT filter off ("?crt=0") unless a test asks for it. Headless
// Chrome renders WebGL in software, where a CRT-filtered frame costs more than
// emulating it; with the filter off the tests are fast and far less sensitive to
// the load of the machine they run on.
async function openPage(query) {
  const page = await chrome.openPage(base + "/web/classic.html" + (query === undefined ? "?crt=0" : query));
  await page.waitFor("window.PCE_ST_APP && PCE_ST_APP.isRunning()", 45000, "machine running");
  // The library restores the floppies of the last session in the background: wait for it, or
  // it could mount over what a test mounts.
  await page.waitFor("window.PCE_ST_LIBRARY && PCE_ST_LIBRARY.isRestored()", 15000, "library restored");
  await page.evaluate(PAGE_HELPERS);
  return page;
}

const DESKTOP_DRAWN = "(async function(){ await __shot(); var bar = __dark(0,0,640,18), bg = __dark(0,100,640,390);" +
  " return bar > 200 && bar < 4000 && bg > 70000 && bg < 120000; })()";

// Waits for the EmuTOS desktop to be drawn (monochrome), using the turbo button.
// The desktop is dotted (~48 % dark pixels), not all black like a freshly
// created video buffer, and has text in the menu bar.
async function reachDesktop(page) {
  await page.evaluate("__click('btnTurbo')");
  await page.waitFor(DESKTOP_DRAWN, 40000, "EmuTOS desktop");
  await page.evaluate("__click('btnTurbo')");
}

async function noPageErrors(page) {
  const bad = page.console.filter(function (l) { return /EXCEPTION|error:/i.test(l); });
  assert.deepStrictEqual(bad, [], "errors in the console");
}

async function lockPointer(page) {
  const box = await page.evaluate("(function(){var r=document.getElementById('screen').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
  await page.mouse("mouseMoved", box.x, box.y);
  await page.mouse("mousePressed", box.x, box.y, "left");
  await page.mouse("mouseReleased", box.x, box.y, "left");
  await page.waitFor("document.pointerLockElement === document.getElementById('screen')", 5000, "pointer captured");
  return box;
}

function pickFile(inputId, bytes, name) {
  return "(function(){var b=Uint8Array.from(atob('" + Buffer.from(bytes).toString("base64") + "'),function(c){return c.charCodeAt(0);});" +
    "var dt=new DataTransfer();dt.items.add(new File([b],'" + name + "'));var i=document.getElementById('" + inputId + "');i.files=dt.files;i.dispatchEvent(new Event('change'));return true;})()";
}


// Center of an element in page coordinates, to click it with real mouse events.
async function centerOf(page, selector) {
  return page.evaluate("(function(){var e=document.querySelector(" + JSON.stringify(selector) + ");e.scrollIntoView({block:'center'});var r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
}

async function clickAt(page, p) {
  await page.mouse("mouseMoved", p.x, p.y);
  await page.mouse("mousePressed", p.x, p.y, "left");
  await page.mouse("mouseReleased", p.x, p.y, "left");
}

// Records every key event the page sends to the machine, in window.__keys.
const RECORD_KEYS = `
  window.__keys = [];
  (function () {
    const down = PCE_ST_APP.onKeyDown, up = PCE_ST_APP.onKeyUp;
    PCE_ST_APP.onKeyDown = function (c) { window.__keys.push('down:' + c); return down.call(PCE_ST_APP, c); };
    PCE_ST_APP.onKeyUp = function (c) { window.__keys.push('up:' + c); return up.call(PCE_ST_APP, c); };
  })();
  true;
`;

test("starts by itself and runs in real time (~71 fps, 1.0x) with audio active", async function () {
  const page = await openPage();
  await page.waitFor("PCE_ST_APP.getStats()", 15000, "statistics");
  await page.sleep(3500);
  const st = await page.evaluate("({ state: PCE_ST_APP.getState(), stats: PCE_ST_APP.getStats(), audio: PCE_ST_APP.getAudioStatus() })");
  assert.strictEqual(st.state.running, true);
  assert.strictEqual(st.state.backend, "webgl2");
  assert.strictEqual(st.state.video.width, 640);
  assert.strictEqual(st.state.video.height, 400);
  assert.ok(st.stats.speed > 0.9 && st.stats.speed < 1.1, "speed " + st.stats.speed);
  assert.ok(st.stats.fps > 60 && st.stats.fps < 80, "fps " + st.stats.fps);
  assert.strictEqual(st.audio.contextState, "running");
  assert.ok(st.audio.underruns <= 8, "audio underruns " + st.audio.underruns);   // allows for a loaded machine
  await noPageErrors(page);
  await page.close();
});

test("the interface is in English and reflects the machine state", async function () {
  const page = await openPage();
  await page.waitFor("PCE_ST_APP.getStats()", 15000);
  const ui = await page.evaluate(`({
    title: document.title,
    lang: document.documentElement.lang,
    startTitle: document.getElementById('btnStart').title,
    romName: document.getElementById('romName').textContent,
    romLoaded: document.getElementById('romStatus').classList.contains('loaded'),
    status: document.getElementById('statusLine').textContent,
    theme: document.documentElement.dataset.uiTheme,
    resetDisabled: document.getElementById('btnReset').disabled,
  })`);
  assert.strictEqual(ui.title, "PCE_ST");
  assert.strictEqual(ui.lang, "en");
  assert.ok(/^Pause emulation/.test(ui.startTitle), "start button title: " + ui.startTitle);
  assert.strictEqual(ui.romName, "EmuTOS");
  assert.strictEqual(ui.romLoaded, true);
  assert.ok(/fps/.test(ui.status) && /640x400/.test(ui.status), "status line: " + ui.status);
  assert.strictEqual(ui.theme, "classic");
  assert.strictEqual(ui.resetDisabled, false);
  const text = await page.evaluate("document.body.innerText");
  assert.ok(!/\b(Iniciar|Pausa|Reiniciar|Velocidad|Guardar|Montar)\b/.test(text), "unexpected non-English text");
  await page.close();
});

test("the pause button stops the clock and resuming restarts it", async function () {
  const page = await openPage();
  await page.waitFor("PCE_ST_APP.getStats()", 15000);
  await page.evaluate("__click('btnStart')");
  await page.waitFor("PCE_ST_APP.isRunning() === false", 5000, "paused");
  await page.sleep(800);
  const c1 = await page.evaluate("PCE_ST_APP.getCounters().then(function(c){return c.clock;})");
  await page.sleep(800);
  const c2 = await page.evaluate("PCE_ST_APP.getCounters().then(function(c){return c.clock;})");
  assert.strictEqual(c1, c2, "the clock does not advance while paused");
  await page.evaluate("__click('btnStart')");
  await page.waitFor("PCE_ST_APP.isRunning() === true", 5000, "resumes");
  await page.sleep(800);
  const c3 = await page.evaluate("PCE_ST_APP.getCounters().then(function(c){return c.clock;})");
  assert.ok(c3 > c2, "the clock advances after resuming");
  await page.close();
});

test("turbo speeds up emulation, reaches the desktop and goes back to real time", async function () {
  const page = await openPage();
  await page.evaluate("__click('btnTurbo')");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getTurbo()"), true);
  await page.sleep(1500);
  const turbo = await page.evaluate("PCE_ST_APP.getStats().speed");
  assert.ok(turbo > 2, "turbo speed " + turbo);
  await page.waitFor(DESKTOP_DRAWN, 40000, "EmuTOS desktop");
  await page.evaluate("__click('btnTurbo')");
  await page.sleep(2500);
  const back = await page.evaluate("PCE_ST_APP.getStats().speed");
  assert.ok(back > 0.9 && back < 1.1, "back to real time: " + back);
  await page.close();
});

test("the real keyboard (Chrome events) reaches TOS: the A key leaves its code in RAM", async function () {
  const page = await openPage();
  await reachDesktop(page);
  await page.evaluate("document.getElementById('screen').focus(); PCE_ST_APP.readMemory(0, 0x20000).then(function(b){ window.__before = b; }); true");
  await page.waitFor("window.__before", 5000, "RAM before");
  // ~80 ms pauses (several frames) between events, like a person.
  await page.key("rawKeyDown", "KeyA", "a", 65); await page.sleep(80);
  await page.key("keyUp", "KeyA", "a", 65); await page.sleep(200);
  await page.evaluate("PCE_ST_APP.readMemory(0, 0x20000).then(function(b){ window.__ram = b; }); true");
  await page.waitFor("window.__ram", 5000, "RAM after");
  const found = await page.evaluate("(function(){var a=window.__before,b=window.__ram;for(var i=0;i<a.length;i++)if(a[i]!==b[i]&&b[i]===0x1e)return true;return false;})()");
  assert.ok(found, "scancode 0x1E appears in RAM after pressing A");
  await page.close();
});

test("the function keys overlay: hidden until the pointer is over the top of the screen, and F1..F10 reach the ST", async function () {
  const page = await openPage();
  await reachDesktop(page);
  const zone = "document.getElementById('functionKeys')";
  assert.strictEqual(await page.evaluate(zone + ".querySelectorAll('.functionKey').length"), 10, "F1..F10 (the ST has no F11 or F12)");
  assert.deepStrictEqual(await page.evaluate("Array.from(" + zone + ".querySelectorAll('.functionKey')).map(function(b){return b.textContent;})"),
    ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10"]);
  assert.strictEqual(await page.evaluate(zone + ".classList.contains('visible')"), false, "hidden at rest");

  const top = await centerOf(page, "#functionKeys");
  await page.mouse("mouseMoved", top.x, top.y);
  await page.waitFor(zone + ".classList.contains('visible')", 3000, "shown while the pointer is over the top of the screen");
  await page.evaluate("PCE_ST_APP.readMemory(0, 0x20000).then(function(b){ window.__before = b; }); true");
  await page.waitFor("window.__before", 5000, "RAM before");
  const f1 = await centerOf(page, ".functionKey[data-code=F1]");
  await page.mouse("mouseMoved", f1.x, f1.y);
  await page.mouse("mousePressed", f1.x, f1.y, "left"); await page.sleep(120);
  assert.strictEqual(await page.evaluate("document.querySelector('.functionKey[data-code=F1]').classList.contains('pressed')"), true, "lit while held");
  await page.mouse("mouseReleased", f1.x, f1.y, "left"); await page.sleep(300);
  assert.strictEqual(await page.evaluate("document.querySelector('.functionKey[data-code=F1]').classList.contains('pressed')"), false, "off after release");
  await page.evaluate("PCE_ST_APP.readMemory(0, 0x20000).then(function(b){ window.__ram = b; }); true");
  await page.waitFor("window.__ram", 5000, "RAM after");
  const found = await page.evaluate("(function(){var a=window.__before,b=window.__ram;for(var i=0;i<a.length;i++)if(a[i]!==b[i]&&b[i]===0x3b)return true;return false;})()");
  assert.ok(found, "scancode 0x3B (F1) appears in RAM after clicking the overlay key");

  await page.mouse("mouseMoved", 5, 5);
  await page.waitFor("!" + zone + ".classList.contains('visible')", 3000, "hidden again when the pointer leaves");
  await page.close();
});

test("audio reaches the worklet: silence at rest, a tone with signal, and back to silence", async function () {
  const page = await openPage();
  await page.waitFor("PCE_ST_APP.getStats()", 15000);
  await page.waitFor("PCE_ST_APP.getAudioStatus().peak === 0", 6000, "silence at startup (no clicks)");
  await page.evaluate("__psg(0, 0xc0); __psg(1, 0x01); __psg(7, 0x3e); __psg(8, 0x0f); true");
  await page.waitFor("PCE_ST_APP.getAudioStatus().peak > 0.1", 6000, "the worklet plays the tone");
  assert.ok(await page.evaluate("PCE_ST_APP.getAudioStatus().peak < 0.6"), "does not clip");
  await page.evaluate("__psg(8, 0); true");
  await page.waitFor("PCE_ST_APP.getAudioStatus().peak === 0", 8000, "back to silence");
  await page.close();
});

test("the audio button mutes the output without stopping the machine", async function () {
  const page = await openPage();
  await page.waitFor("PCE_ST_APP.getStats()", 15000);
  await page.evaluate("__click('btnAudio')");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getAudioEnabled()"), false);
  await page.evaluate("__psg(0, 0xc0); __psg(1, 0x01); __psg(7, 0x3e); __psg(8, 0x0f); true");
  // The PSG really plays the tone (its registers are set): the proof is that it
  // reaches the worklet as soon as the audio is switched back on.
  await page.sleep(1500);
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getAudioStatus().peak"), 0, "muted: nothing reaches the worklet");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.isRunning()"), true);
  await page.evaluate("__click('btnAudio')");
  await page.waitFor("PCE_ST_APP.getAudioStatus().peak > 0.1", 6000, "the tone is heard once audio is back on");
  await page.close();
});

test("the CRT filter renders with WebGL2; its button switches it and remembers the choice", async function () {
  const page = await openPage("?crt=1");
  await page.waitFor("PCE_ST_APP.getStats()", 30000, "statistics");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getCrtEnabled()"), true);
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getRendererBackend()"), "webgl2");
  assert.ok(await page.evaluate("PCE_ST_APP.getStats().fps") > 30, "the filtered video keeps a usable frame rate");
  await page.evaluate("__click('btnCrt')");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getCrtEnabled()"), false);
  assert.strictEqual(await page.evaluate("localStorage.getItem('pce_st_crt_enabled')"), "false");
  assert.strictEqual(await page.evaluate("document.getElementById('screen').classList.contains('crtDisabled')"), true);
  await page.evaluate("__click('btnCrt')");
  assert.strictEqual(await page.evaluate("localStorage.getItem('pce_st_crt_enabled')"), "true");
  await page.close();
});

test("the monitor and memory selectors restart the machine with the new hardware", async function () {
  const page = await openPage();
  await page.evaluate("__click('btnControlsCollapse')");
  await page.evaluate("__select('monitorSelect', 'color')");
  await page.waitFor("PCE_ST_APP.getState().video.width === 320 && PCE_ST_APP.getState().video.height === 200", 15000, "320x200");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getConfig().mono"), false);
  assert.strictEqual(await page.evaluate("localStorage.getItem('pce_st_monitor')"), "color");
  await page.evaluate("__select('ramSelect', '2048')");
  await page.waitFor("PCE_ST_APP.getConfig().ramKB === 2048", 15000, "2 MB configured");
  // TOS records the top of physical memory (phystop, at 0x42E): wait until it has run.
  await page.waitFor("PCE_ST_APP.readMemory(0x42e, 4).then(function(b){return ((b[0]<<24)|(b[1]<<16)|(b[2]<<8)|b[3])>>>0 === 0x200000;})", 20000, "phystop = 2 MB");
  await noPageErrors(page);
  await page.close();
});

test("a floppy chosen with the file selector is mounted, and Save A: returns the image", async function () {
  const page = await openPage();
  const img = makeBlankST("WEBTEST", [{ name: "HELLO.TXT", data: "hello from the browser" }]);
  assert.strictEqual(await page.evaluate("document.getElementById('btnSaveFloppy').disabled"), true);
  await page.evaluate(pickFile("disk1", img, "web_test.st"));
  await page.waitFor("PCE_ST_APP.hasMountedFloppy(0)", 5000, "floppy mounted");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getFloppyInfo(0).name"), "web_test.st");
  assert.strictEqual(await page.evaluate("document.getElementById('btnSaveFloppy').disabled"), false);
  const r = await page.evaluate("PCE_ST_APP.flushFloppy(0).then(function(f){return {n:f.bytes.length,sum:f.bytes.reduce(function(a,b){return (a*31+b)>>>0;},0)};})");
  assert.strictEqual(r.n, img.length);
  let sum = 0;
  for (let i = 0; i < img.length; i++) sum = (sum * 31 + img[i]) >>> 0;
  assert.strictEqual(r.sum, sum, "the floppy comes back identical");
  assert.deepStrictEqual(listRoot(img).map(function (e) { return e.name; }), ["HELLO.TXT"]);
  await page.close();
});

test("the disk library mounts floppies and programs through the proxy and persists them", async function () {
  const page = await openPage();
  await page.waitFor("PCE_ST_LIBRARY.isReady()", 10000, "library ready");
  const tag = "T" + Date.now().toString(36).toUpperCase().slice(-7);  // fits 8.3
  const img = makeBlankST("LIBTEST", [{ name: "HELLO.TXT", data: "from the library" }]);
  const b64 = function (bytes) { return Buffer.from(bytes).toString("base64"); };
  const decode = "function(t){return Uint8Array.from(atob(t),function(c){return c.charCodeAt(0);});}";
  const added = await page.evaluate("(async function(){var d=" + decode + ";" +
    "var f=await PCE_ST_LIBRARY.addFile('" + tag + ".ST', d('" + b64(img) + "'));" +
    "var p=await PCE_ST_LIBRARY.addFile('" + tag + ".PRG', d('" + b64(Buffer.from([0x60, 0x1a, 0, 0])) + "'));" +
    "await PCE_ST_LIBRARY.mountFile(f.id, 0); await PCE_ST_LIBRARY.mountFile(p.id, 1);" +
    "return {f:f.id,p:p.id};})()");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.hasMountedFloppy(0) && PCE_ST_APP.hasMountedFloppy(1)"), true);
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getFloppyInfo(0).name"), tag + ".ST");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getFloppyInfo(1).name"), tag + ".ST".replace(".ST", ".ST"), "the program is mounted as a generated floppy");
  const wrapped = await page.evaluate("PCE_ST_APP.flushFloppy(1).then(function(f){return PCE_STImage.verify(f.bytes);})");
  assert.strictEqual(wrapped.valid, true);
  assert.deepStrictEqual(wrapped.files.map(function (f) { return f.path; }), [tag + ".PRG"]);
  const back = await page.evaluate("PCE_ST_APP.flushFloppy(0).then(function(f){return f.bytes.length;})");
  assert.strictEqual(back, img.length);
  assert.strictEqual(await page.evaluate("PCE_ST_LIBRARY.listFiles().filter(function(f){return f.mountedSlot>=0&&f.name.indexOf('" + tag + "')===0;}).length"), 2);
  // Persistence: a new page sees the entries (IndexedDB).
  await page.evaluate("PCE_ST_LIBRARY.unmountFile('" + added.f + "')");
  await page.sleep(500);
  await page.close(true);
  const again = await openPage();
  await again.waitFor("PCE_ST_LIBRARY.isReady()", 10000, "library ready again");
  assert.strictEqual(await again.evaluate("PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name.indexOf('" + tag + "')===0;}).length"), 2);
  await again.evaluate("PCE_ST_LIBRARY.deleteFile('" + added.f + "').then(function(){return PCE_ST_LIBRARY.deleteFile('" + added.p + "');})");
  await again.close();
});

test("a ROM chosen with the file selector restarts the machine; a wrong size is rejected", async function () {
  const page = await openPage();
  const rom = fs.readFileSync(path.join(__dirname, "..", "..", "roms", "emutos", "etos192us.img"));
  await page.evaluate(pickFile("romInput", Buffer.alloc(1000), "tiny.img"));
  await page.sleep(500);
  assert.strictEqual(await page.evaluate("document.getElementById('romName').textContent"), "EmuTOS", "the label is unchanged");
  await page.evaluate(pickFile("romInput", rom, "my_tos.img"));
  await page.waitFor("document.getElementById('romName').textContent === 'my_tos'", 15000, "ROM label");
  await page.waitFor("PCE_ST_APP.isRunning() && PCE_ST_APP.getStats()", 15000, "running again");
  await page.close();
});

test("the theme selector applies and remembers the theme", async function () {
  const page = await openPage();
  await page.evaluate("__click('btnControlsCollapse')");
  // Atari ST, not the default (CyberDeck), so the test proves that the choice changes the theme.
  await page.evaluate("__select('uiThemeSelect', 'st')");
  assert.strictEqual(await page.evaluate("document.documentElement.dataset.uiTheme"), "st");
  assert.strictEqual(await page.evaluate("localStorage.getItem('pce_st_ui_theme')"), "st");
  await page.close();
});

test("a first visit opens with the CyberDeck theme and the Work layout; unknown stored values fall back to them", async function () {
  const READ = `({
    theme: document.documentElement.dataset.uiTheme,
    themeSelect: document.getElementById('uiThemeSelect').value,
    layout: document.querySelector('.layout').dataset.layoutScheme,
    workPressed: document.getElementById('btnLayoutWork').getAttribute('aria-pressed'),
    emulationPressed: document.getElementById('btnLayoutEmulation').getAttribute('aria-pressed'),
    libraryHidden: document.getElementById('diskLibraryPanel').hidden,
  })`;
  const EXPECTED = { theme: "classic", themeSelect: "classic", layout: "work", workPressed: "true", emulationPressed: "false", libraryHidden: false };
  const page = await openPage();
  assert.deepStrictEqual(await page.evaluate(READ), EXPECTED, "first visit");
  await page.evaluate("localStorage.setItem('pce_st_ui_theme', 'no-such-theme'); localStorage.setItem('pce_st_layout_scheme', 'no-such-layout'); true");
  await page.close(true);
  const again = await openPage();
  assert.deepStrictEqual(await again.evaluate(READ), EXPECTED, "after storing unknown values");
  await again.close();
});

test("a snapshot restores the exact machine state", async function () {
  const page = await openPage();
  await page.waitFor("PCE_ST_APP.getStats()", 15000);
  await page.evaluate("__click('btnStart')");
  await page.waitFor("PCE_ST_APP.isRunning() === false", 5000, "paused");
  const hashA = await page.evaluate("PCE_ST_APP.getStateHash()");
  await page.evaluate("PCE_ST_APP.saveSnapshot().then(function(s){ window.__snap = s; return true; })");
  await page.evaluate("PCE_ST_APP.stepFrames(30)");
  const hashB = await page.evaluate("PCE_ST_APP.getStateHash()");
  assert.notStrictEqual(hashA, hashB, "stepping changes the state");
  await page.evaluate("PCE_ST_APP.loadSnapshot(window.__snap).then(function(){ return true; })");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getStateHash()"), hashA, "the restored state matches");
  await page.evaluate("PCE_ST_APP.stepFrames(30)");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getStateHash()"), hashB, "it continues identically");
  await page.close();
});

// ---- ACSI hard disks through the proxy ----

const Hd = require("../../web/js/core/hd_image.js");

function hdBytesExpr(label, files) {
  return "Uint8Array.from(atob('" + Buffer.from(Hd.create({ sizeMB: 32, label: label, files: files || [] })).toString("base64") + "'),function(c){return c.charCodeAt(0);})";
}
const DRVBITS = "PCE_ST_APP.readMemory(0x4c2, 4).then(function(b){return ((b[0]<<24)|(b[1]<<16)|(b[2]<<8)|b[3])>>>0;})";

test("hard disks: a disk mounted on the running machine waits for a restart, then TOS sees C:", async function () {
  const page = await openPage();
  await reachDesktop(page);
  const r = await page.evaluate("PCE_ST_APP.mountHardDisk(0, " + hdBytesExpr("WEB", [{ name: "HELLO.TXT", data: "hi" }]) + ", 'web.img')");

  assert.deepStrictEqual(r, { ok: true, pending: true });
  assert.deepStrictEqual(await page.evaluate("PCE_ST_APP.getHardDiskInfo(0)"), { disk: null, pending: { action: "mount", name: "web.img" } });
  assert.strictEqual(await page.evaluate(DRVBITS), 0x3, "not seen before the restart");
  await page.evaluate("PCE_ST_APP.powerCycle()");
  await page.waitFor("PCE_ST_APP.getHardDiskInfo(0).disk !== null", 10000, "disk applied");
  assert.deepStrictEqual(await page.evaluate("PCE_ST_APP.getHardDiskInfo(0)"), { disk: { name: "web.img", size: 32 * 1024 * 1024, modified: false, writes: 0 }, pending: null });
  await reachDesktop(page);
  assert.strictEqual(await page.evaluate(DRVBITS), 0x7, "C: after the restart");
  await noPageErrors(page);
  await page.close();
});

test("hard disks: flushHardDisk returns the image, and an ejected disk is handed back at the restart", async function () {
  const page = await openPage();
  await page.evaluate("PCE_ST_APP.mountHardDisk(1, " + hdBytesExpr("BACK", [{ name: "A.TXT", data: "a" }]) + ", 'back.img').then(function(){ return PCE_ST_APP.reset(); })");
  await page.waitFor("PCE_ST_APP.getHardDiskInfo(1).disk !== null", 10000, "disk applied");
  const flushed = await page.evaluate("PCE_ST_APP.flushHardDisk(1).then(function(h){ return { name: h.name, size: h.bytes.length, head: Array.from(h.bytes.subarray(0x1c6, 0x1ca)) }; })");
  assert.deepStrictEqual(flushed, { name: "back.img", size: 32 * 1024 * 1024, head: [1, 0x42, 0x47, 0x4d] }, "AHDI entry: exists, BGM");

  await page.evaluate("window.__released = []; PCE_ST_APP.onHardDiskReleased(function(e){ window.__released.push({ unit: e.unit, name: e.name, size: e.bytes.length }); }); true");
  assert.deepStrictEqual(await page.evaluate("PCE_ST_APP.unmountHardDisk(1)"), { ok: true, pending: true });
  assert.deepStrictEqual(await page.evaluate("PCE_ST_APP.getHardDiskInfo(1).pending"), { action: "unmount" });
  await page.evaluate("PCE_ST_APP.reset()");
  await page.waitFor("window.__released.length === 1", 10000, "released event");
  assert.deepStrictEqual(await page.evaluate("window.__released[0]"), { unit: 1, name: "back.img", size: 32 * 1024 * 1024 });
  assert.deepStrictEqual(await page.evaluate("PCE_ST_APP.getHardDiskInfo(1)"), { disk: null, pending: null });
  await page.close();
});

test("hard disks: snapshots are refused while a hard disk is mounted or about to be", async function () {
  const page = await openPage();
  await page.evaluate("PCE_ST_APP.saveSnapshot().then(function(s){ window.__snap = s; return true; })");
  await page.evaluate("PCE_ST_APP.mountHardDisk(0, " + hdBytesExpr("SNAP") + ", 'snap.img')");
  const refused = "function(p){ return p.then(function(){ return 'accepted'; }, function(e){ return e.message; }); }";

  assert.match(await page.evaluate("(" + refused + ")(PCE_ST_APP.saveSnapshot())"), /hard disk is mounted/, "pending mount");
  await page.evaluate("PCE_ST_APP.reset()");
  await page.waitFor("PCE_ST_APP.getHardDiskInfo(0).disk !== null", 10000, "disk applied");
  assert.match(await page.evaluate("(" + refused + ")(PCE_ST_APP.saveSnapshot())"), /hard disk is mounted/, "mounted");
  const hash = await page.evaluate("PCE_ST_APP.pause().then(function(){ return PCE_ST_APP.getStateHash(); })");
  assert.match(await page.evaluate("(" + refused + ")(PCE_ST_APP.loadSnapshot(window.__snap))"), /hard disk is mounted/, "loading too");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getStateHash()"), hash, "the refused load left the machine alone");
  await page.close();
});

// ---- the hard-disk panel ----

const HD_LIST = "PCE_ST_HD_LIBRARY.list().then(function(l){return l.map(function(d){return d.name;});})";
function hdItemButton(name, cls) {
  return "Array.from(document.querySelectorAll('#hardDiskPanel .hd-item')).filter(function(li){return li.querySelector('.hd-item-name').textContent===" + JSON.stringify(name) + ";})[0].querySelector('." + cls + "')";
}

test("the hard-disk panel: a blank disk is created, D: waits for C:, and mounting asks to restart", async function () {
  const page = await openPage();
  await page.evaluate("__click('btnHardDisks')");
  assert.strictEqual(await page.evaluate("document.getElementById('hardDiskPanel').hidden"), false);
  await page.evaluate("(function(){var p=document.getElementById('hardDiskPanel');p.querySelector('.hd-new-name').value='Work.img';p.querySelector('.hd-size').value='8';p.querySelector('.hd-create').click();return true;})()");
  await page.waitFor(hdItemButton("Work.img", "hd-mount-c") + " !== undefined", 5000, "the disk is listed");
  assert.deepStrictEqual(await page.evaluate(HD_LIST), ["Work.img"]);
  assert.strictEqual(await page.evaluate("PCE_ST_HD_LIBRARY.list().then(function(l){return l[0].size;})"), 8 * 1024 * 1024);
  assert.strictEqual(await page.evaluate(hdItemButton("Work.img", "hd-mount-d") + ".disabled"), true, "D: is not offered while C: is empty");

  await page.evaluate(hdItemButton("Work.img", "hd-mount-c") + ".click()");
  await page.waitFor("document.querySelector('#hardDiskPanel .hd-restart-dialog').open", 5000, "the restart dialog");
  assert.deepStrictEqual(await page.evaluate("PCE_ST_APP.getHardDiskInfo(0).pending"), { action: "mount", name: "Work.img" });
  assert.match(await page.evaluate("document.querySelector('#hardDiskPanel .hd-restart-text').textContent"), /C: when the machine restarts/);
  await page.evaluate("document.querySelector('#hardDiskPanel .hd-restart-now').click()");
  await page.waitFor("PCE_ST_APP.getHardDiskInfo(0).disk && PCE_ST_APP.getHardDiskInfo(0).disk.name === 'Work.img'", 15000, "C: after the restart");
  assert.strictEqual(await page.evaluate("document.querySelector('#hardDiskPanel .hd-restart-dialog').open"), false);
  await reachDesktop(page);
  assert.strictEqual(await page.evaluate(DRVBITS), 0x7, "TOS sees C:");

  // With C: in place, a second disk can go to D:; then C: cannot be emptied before D:.
  await page.evaluate("(function(){var p=document.getElementById('hardDiskPanel');p.querySelector('.hd-new-name').value='Data.img';p.querySelector('.hd-create').click();return true;})()");
  await page.waitFor(hdItemButton("Data.img", "hd-mount-d") + " !== undefined && !" + hdItemButton("Data.img", "hd-mount-d") + ".disabled", 5000, "D: offered");
  await page.evaluate(hdItemButton("Data.img", "hd-mount-d") + ".click()");
  await page.waitFor("document.querySelector('#hardDiskPanel .hd-restart-dialog').open", 5000, "the restart dialog again");
  await page.evaluate("document.querySelector('#hardDiskPanel .hd-restart-later').click()");
  await page.waitFor("document.querySelector('#hardDiskPanel .hd-unit[data-unit=\"0\"] .hd-unmount').disabled", 5000, "C: locked");
  assert.deepStrictEqual(await page.evaluate("PCE_ST_APP.getHardDiskInfo(1)"), { disk: null, pending: { action: "mount", name: "Data.img" } }, "Later leaves it pending");

  // The snapshot panel explains why it cannot save.
  await page.evaluate("document.querySelector('#snapshotPanel .snapshot-save-btn').click()");
  await page.waitFor("/hard disk/.test(document.querySelector('#snapshotPanel .snapshot-status').textContent)", 5000, "snapshot refused");
  await noPageErrors(page);
  await page.close();
});

test("a guest write to C: is saved in the hard-disk library once the guest is quiet", async function () {
  const page = await openPage();
  const img = Buffer.from(Hd.create({ sizeMB: 32, label: "GUEST", files: [{ name: "HELLO.TXT", data: "hello" }] }));
  await page.evaluate("PCE_ST_HD_LIBRARY.add('Guest.img', Uint8Array.from(atob('" + img.toString("base64") + "'),function(c){return c.charCodeAt(0);}))" +
    ".then(function(d){ window.__hid = d.id; return PCE_ST_HD_UI.mount(0, d.id); }).then(function(){ return PCE_ST_APP.powerCycle(); })");
  await page.waitFor("PCE_ST_APP.getHardDiskInfo(0).disk !== null", 15000, "C: attached");
  await reachDesktop(page);
  // Open C: and create a folder named X, with the clock stopped between inputs.
  await page.evaluate("(async function(){var A=PCE_ST_APP;await A.pause();var f=function(n){return A.stepFrames(n);};await f(400);" +
    "for(var i=0;i<5;i++){A.mouse(-25,-32,0);await f(2);} A.mouse(0,-2,0); await f(8);" +
    "for(var k=0;k<2;k++){A.mouse(0,0,1);await f(2);A.mouse(0,0,0);await f(3);} await f(200);" +
    "var press=async function(c){A.onKeyDown(c);await f(4);A.onKeyUp(c);await f(4);};" +
    "A.onKeyDown('ControlLeft'); await f(3); await press('KeyN'); A.onKeyUp('ControlLeft'); await f(60);" +
    "await press('KeyX'); await press('Enter'); await f(300); await A.start(); return true;})()");
  const names = "PCE_ST_HD_LIBRARY.get(window.__hid).then(function(r){return PCE_STHardDisk.listRoot(r.bytes).map(function(e){return e.name;}).sort().join();})";
  await page.waitFor(names + ".then(function(n){return n === 'HELLO.TXT,X';})", 20000, "the library holds the folder");
  await page.waitFor("PCE_ST_APP.getHardDiskInfo(0).disk.modified === false", 5000, "nothing left unsaved");
  await page.close();
});

test("the C: LED lights while TOS reads the hard disk at boot and goes off afterwards; D: stays dark", async function () {
  const page = await openPage();
  const img = Buffer.from(Hd.create({ sizeMB: 8, label: "LED" }));
  const led = function (u) { return "document.querySelector('#hardDiskPanel .hd-led[data-unit=\"" + u + "\"]')"; };
  await page.evaluate("window.__hda=[];PCE_ST_APP.onHardDiskActivity(function(a){window.__hda.push(a.unit+a.operation);});" +
    "window.__dLit=false;new MutationObserver(function(){if(" + led(1) + ".classList.contains('active'))window.__dLit=true;}).observe(" + led(1) + ",{attributes:true});true");
  assert.strictEqual(await page.evaluate(led(0) + ".className"), "disklib-mounted-activity hd-led", "dark before any disk");

  await page.evaluate("PCE_ST_HD_LIBRARY.add('Led.img', Uint8Array.from(atob('" + img.toString("base64") + "'),function(c){return c.charCodeAt(0);}))" +
    ".then(function(d){ return PCE_ST_HD_UI.mount(0, d.id); }).then(function(){ return PCE_ST_APP.powerCycle(); })");
  await page.waitFor(led(0) + ".classList.contains('active') && " + led(0) + ".classList.contains('disklib-activity-read')", 15000, "C: LED reading");
  assert.strictEqual(await page.evaluate(led(0) + ".title"), "Reading");
  await reachDesktop(page);
  await page.waitFor("!" + led(0) + ".classList.contains('active')", 10000, "C: LED off once TOS stops reading");

  assert.strictEqual(await page.evaluate("window.__hda.indexOf('0read') >= 0"), true, "the proxy reported reads on unit 0");
  assert.strictEqual(await page.evaluate("window.__hda.some(function(a){return a.charAt(0)==='1';})"), false, "nothing on unit 1");
  assert.strictEqual(await page.evaluate("window.__dLit"), false, "the D: LED never lit");
  await noPageErrors(page);
  await page.close();
});

test("hard disks in C: and D: come back after a reload, attached before the machine starts", async function () {
  const page = await openPage();
  const bytes = function (label) { return "Uint8Array.from(atob('" + Buffer.from(Hd.create({ sizeMB: 8, label: label })).toString("base64") + "'),function(c){return c.charCodeAt(0);})"; };
  await page.evaluate("(async function(){var L=PCE_ST_HD_LIBRARY;var c=await L.add('Keep C.img'," + bytes("KC") + ");var d=await L.add('Keep D.img'," + bytes("KD") + ");" +
    "await PCE_ST_HD_UI.mount(0,c.id);await PCE_ST_HD_UI.mount(1,d.id);return true;})()");
  assert.deepStrictEqual(await page.evaluate("PCE_ST_HD_LIBRARY.getMounts().then(function(m){return m.map(Boolean);})"), [true, true]);
  await page.sleep(300);                       // let IndexedDB finish
  await page.close(true);

  const again = await openPage();
  assert.deepStrictEqual(await again.evaluate("[PCE_ST_APP.getHardDiskInfo(0).disk.name, PCE_ST_APP.getHardDiskInfo(1).disk.name, PCE_ST_APP.getHardDiskInfo(0).pending, PCE_ST_APP.getHardDiskInfo(1).pending]"),
    ["Keep C.img", "Keep D.img", null, null], "attached at once, no restart pending");
  await reachDesktop(again);
  assert.strictEqual(await again.evaluate(DRVBITS), 0xf, "TOS sees C: and D: on the first boot");
  await again.close();
});

test("clicking the screen captures the mouse (Pointer Lock) and the mouse button toggles it", async function () {
  const page = await openPage();
  await reachDesktop(page);
  await lockPointer(page);
  // The button follows the pointerlockchange event, which fires a moment after the lock is set.
  await page.waitFor("document.getElementById('btnMouse').classList.contains('active')", 5000, "mouse button active");
  await page.evaluate("__click('btnMouse')");
  await page.waitFor("document.pointerLockElement === null", 5000, "pointer released");
  await page.waitFor("!document.getElementById('btnMouse').classList.contains('active')", 5000, "mouse button inactive");
  await page.close();
});

test("with the pointer captured, moving the mouse reaches the TOS cursor", async function () {
  const page = await openPage();
  await reachDesktop(page);
  const box = await lockPointer(page);
  await page.sleep(300);
  await page.evaluate("__shot()"); await page.evaluate("__mark()");
  for (let i = 1; i <= 12; i++) { await page.mouse("mouseMoved", box.x + i * 8, box.y + i * 4); await page.sleep(30); }
  await page.sleep(400);
  await page.evaluate("__shot()");
  const moved = await page.evaluate("__diff(0,0,640,400)");
  assert.ok(moved > 20, "the TOS cursor moved (" + moved + " different pixels)");
  await page.close();
});

test("the on-screen keyboard shows and hides, and every key maps to an ST key", async function () {
  const page = await openPage();
  assert.strictEqual(await page.evaluate("document.getElementById('keyboardPanel').hidden"), true, "hidden at first");
  await page.evaluate("__click('btnKeyboard')");
  assert.strictEqual(await page.evaluate("document.getElementById('keyboardPanel').hidden"), false);
  assert.strictEqual(await page.evaluate("document.getElementById('btnKeyboard').classList.contains('active')"), true);
  const info = await page.evaluate(`(function () {
    var keys = Array.from(document.querySelectorAll('#stKeyboard button.stKey'));
    return {
      total: keys.length,
      disabled: keys.filter(function (k) { return k.disabled; }).length,
      unmapped: keys.filter(function (k) { return k.dataset.code && !PCE_STKeymap.pceKeyName(k.dataset.code); }).map(function (k) { return k.dataset.code; }),
      has: ['F1','F10','Escape','Enter','Space','ShiftLeft','ShiftRight','ControlLeft','AltLeft','CapsLock','Delete','Backspace','End','PageDown','Insert','Home','ArrowUp','Numpad0','NumpadEnter'].filter(function (c) { return !document.querySelector('#stKeyboard [data-code="' + c + '"]'); }),
    };
  })()`);
  assert.ok(info.total >= 90, "keys on the keyboard: " + info.total);
  assert.deepStrictEqual(info.unmapped, [], "keys with no mapping to an ST key");
  assert.deepStrictEqual(info.has, [], "expected keys are missing");
  assert.strictEqual(info.disabled, 2, "( and ) are drawn but disabled");
  await page.evaluate("__click('btnKeyboard')");
  assert.strictEqual(await page.evaluate("document.getElementById('keyboardPanel').hidden"), true);
  await page.close();
});

test("clicking an on-screen key reaches TOS (A leaves its scancode in RAM)", async function () {
  const page = await openPage();
  await reachDesktop(page);
  await page.evaluate("__click('btnKeyboard')");
  await page.evaluate("PCE_ST_APP.readMemory(0, 0x20000).then(function(b){ window.__before = b; }); true");
  await page.waitFor("window.__before", 5000, "RAM before");
  const a = await centerOf(page, '#stKeyboard [data-code="KeyA"]');
  await page.mouse("mouseMoved", a.x, a.y);
  await page.mouse("mousePressed", a.x, a.y, "left"); await page.sleep(120);
  assert.strictEqual(await page.evaluate("document.querySelector('#stKeyboard [data-code=\"KeyA\"]').classList.contains('pressed')"), true, "the key looks pressed");
  await page.mouse("mouseReleased", a.x, a.y, "left"); await page.sleep(250);
  assert.strictEqual(await page.evaluate("document.querySelector('#stKeyboard [data-code=\"KeyA\"]').classList.contains('pressed')"), false, "and released");
  await page.evaluate("PCE_ST_APP.readMemory(0, 0x20000).then(function(b){ window.__ram = b; }); true");
  await page.waitFor("window.__ram", 5000, "RAM after");
  const found = await page.evaluate("(function(){var a=window.__before,b=window.__ram;for(var i=0;i<a.length;i++)if(a[i]!==b[i]&&b[i]===0x1e)return true;return false;})()");
  assert.ok(found, "scancode 0x1E appears in RAM after clicking A");
  await page.close();
});

test("on-screen modifiers: one tap holds until the next key, a double tap locks, a tap unlocks", async function () {
  const page = await openPage();
  await page.evaluate("__click('btnKeyboard')");
  await page.evaluate(RECORD_KEYS);
  const shift = await centerOf(page, '#stKeyboard [data-code="ShiftLeft"]');
  const a = await centerOf(page, '#stKeyboard [data-code="KeyA"]');
  const state = function () { return page.evaluate("PCE_ST_KEYBOARD.getModifierState('ShiftLeft')"); };

  // One tap: held (amber), released after the next ordinary key.
  await page.mouse("mouseMoved", shift.x, shift.y);
  await page.mouse("mousePressed", shift.x, shift.y, "left"); await page.mouse("mouseReleased", shift.x, shift.y, "left");
  assert.strictEqual(await state(), "latched");
  assert.strictEqual(await page.evaluate("document.querySelector('#stKeyboard [data-code=\"ShiftLeft\"]').classList.contains('latched')"), true);
  await clickAt(page, a); await page.sleep(100);
  assert.strictEqual(await state(), "off", "released after the key");
  assert.deepStrictEqual(await page.evaluate("window.__keys"), ["down:ShiftLeft", "down:KeyA", "up:KeyA", "up:ShiftLeft"]);

  // Double tap: locked (red); it survives ordinary keys.
  await page.evaluate("window.__keys = []; true");
  await page.mouse("mouseMoved", shift.x, shift.y);
  for (let i = 0; i < 2; i++) { await page.mouse("mousePressed", shift.x, shift.y, "left"); await page.mouse("mouseReleased", shift.x, shift.y, "left"); }
  assert.strictEqual(await state(), "locked");
  await clickAt(page, a); await page.sleep(100);
  assert.strictEqual(await state(), "locked", "still locked after a key");
  // A later single tap unlocks it.
  await page.sleep(500);
  await page.mouse("mouseMoved", shift.x, shift.y);
  await page.mouse("mousePressed", shift.x, shift.y, "left"); await page.mouse("mouseReleased", shift.x, shift.y, "left");
  assert.strictEqual(await state(), "off");
  assert.deepStrictEqual(await page.evaluate("window.__keys"), ["down:ShiftLeft", "down:KeyA", "up:KeyA", "up:ShiftLeft"]);

  // Hiding the keyboard lets go of anything still held.
  await page.evaluate("window.__keys = []; true");
  await page.mouse("mouseMoved", shift.x, shift.y);
  await page.mouse("mousePressed", shift.x, shift.y, "left"); await page.mouse("mouseReleased", shift.x, shift.y, "left");
  await page.evaluate("__click('btnKeyboard')");
  assert.deepStrictEqual(await page.evaluate("window.__keys"), ["down:ShiftLeft", "up:ShiftLeft"]);
  await page.close();
});

test("a physical key lights up its on-screen key", async function () {
  const page = await openPage();
  await page.evaluate("__click('btnKeyboard')");
  await page.evaluate("document.getElementById('screen').focus(); true");
  const lit = "document.querySelector('#stKeyboard [data-code=\"KeyQ\"]').classList.contains('pressed')";
  await page.key("rawKeyDown", "KeyQ", "q", 81);
  assert.strictEqual(await page.evaluate(lit), true, "lit while held");
  await page.key("keyUp", "KeyQ", "q", 81);
  assert.strictEqual(await page.evaluate(lit), false, "off after release");
  await page.close();
});

test("the on-screen joystick: dragging the stick and the fire button reach the machine", async function () {
  const page = await openPage();
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getJoystickEnabled()"), false);
  await page.evaluate("__click('btnJoystick')");
  assert.strictEqual(await page.evaluate("document.getElementById('joystickPanel').hidden"), false);
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getJoystickEnabled()"), true);
  const port1 = function () { return page.evaluate("PCE_ST_APP.getJoystickState().then(function(s){return s.port1;})"); };
  await page.sleep(300);
  assert.strictEqual(await port1(), 0);

  const stick = await centerOf(page, "#joystickStick");
  await page.mouse("mouseMoved", stick.x, stick.y);
  await page.mouse("mousePressed", stick.x, stick.y, "left");
  await page.mouse("mouseMoved", stick.x, stick.y - 25); await page.sleep(150);
  assert.strictEqual(await port1(), 0x01, "up");
  assert.strictEqual(await page.evaluate("document.getElementById('glowUp').classList.contains('active')"), true, "the indicator lights");
  await page.mouse("mouseMoved", stick.x - 25, stick.y - 25); await page.sleep(150);
  assert.strictEqual(await port1(), 0x05, "up + left");
  await page.mouse("mouseReleased", stick.x - 25, stick.y - 25, "left"); await page.sleep(150);
  assert.strictEqual(await port1(), 0, "released");

  const fire = await centerOf(page, "#fireButton");
  await page.mouse("mouseMoved", fire.x, fire.y);
  await page.mouse("mousePressed", fire.x, fire.y, "left"); await page.sleep(150);
  assert.strictEqual(await port1(), 0x80, "fire");
  await page.mouse("mouseReleased", fire.x, fire.y, "left"); await page.sleep(150);
  assert.strictEqual(await port1(), 0);

  await page.evaluate("__click('btnJoystick')");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getJoystickEnabled()"), false, "off when hidden");
  await page.close();
});

test("the keyboard joystick: arrows and Left Ctrl drive port 1 and do not reach the ST keyboard", async function () {
  const page = await openPage();
  const port1 = function () { return page.evaluate("PCE_ST_APP.getJoystickState().then(function(s){return s.port1;})"); };
  const press = async function (code, key, vk) { await page.key("rawKeyDown", code, key, vk); await page.sleep(120); };
  const release = async function (code, key, vk) { await page.key("keyUp", code, key, vk); await page.sleep(120); };
  await page.evaluate("__click('btnKeyboard'); document.getElementById('screen').focus(); true");
  const lit = "document.querySelector('#stKeyboard [data-code=\"ArrowUp\"]').classList.contains('pressed')";

  // Off by default: an arrow is a plain key (it lights its on-screen key) and the stick stays still.
  assert.strictEqual(await page.evaluate("document.getElementById('btnKeyJoystick').getAttribute('aria-pressed')"), "false");
  await press("ArrowUp", "ArrowUp", 38);
  assert.strictEqual(await page.evaluate(lit), true, "off: the arrow is a keyboard key");
  assert.strictEqual(await port1(), 0, "off: the stick does not move");
  await release("ArrowUp", "ArrowUp", 38);

  await page.evaluate("__click('btnKeyJoystick')");
  assert.strictEqual(await page.evaluate("document.getElementById('btnKeyJoystick').getAttribute('aria-pressed')"), "true");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getJoystickEnabled()"), true, "turning it on switches the machine's joystick mode on");
  await page.evaluate("document.getElementById('screen').focus(); true");

  await press("ArrowUp", "ArrowUp", 38);
  assert.strictEqual(await port1(), 0x01, "up");
  assert.strictEqual(await page.evaluate(lit), false, "on: the arrow does not reach the ST keyboard");
  await press("ArrowLeft", "ArrowLeft", 37);
  assert.strictEqual(await port1(), 0x05, "up + left");
  await press("ControlLeft", "Control", 17);
  assert.strictEqual(await port1(), 0x85, "up + left + fire (Left Ctrl)");
  await release("ArrowUp", "ArrowUp", 38);
  await release("ArrowLeft", "ArrowLeft", 37);
  assert.strictEqual(await port1(), 0x80, "only fire");
  await release("ControlLeft", "Control", 17);
  assert.strictEqual(await port1(), 0, "all released");
  await press("ArrowDown", "ArrowDown", 40); await press("ArrowRight", "ArrowRight", 39);
  assert.strictEqual(await port1(), 0x0a, "down + right");
  await release("ArrowDown", "ArrowDown", 40); await release("ArrowRight", "ArrowRight", 39);

  assert.strictEqual(await page.evaluate("window.localStorage.getItem('pce_st_key_joystick')"), "1", "the choice is remembered");
  await page.evaluate("__click('btnKeyJoystick')");
  await press("ArrowUp", "ArrowUp", 38);
  assert.strictEqual(await port1(), 0, "off again: the stick does not move");
  assert.strictEqual(await page.evaluate(lit), true, "off again: the arrow is a keyboard key");
  await release("ArrowUp", "ArrowUp", 38);
  await page.close();
});

test("the joystick mode survives a machine restart", async function () {
  const page = await openPage();
  await page.evaluate("__click('btnJoystick')");
  await page.evaluate("PCE_ST_APP.powerCycle().then(function(){ return true; })");
  await page.waitFor("PCE_ST_APP.isRunning()", 20000, "running after the restart");
  await page.evaluate("PCE_ST_APP.joystick({ up: true, fire: true }); true");
  await page.waitFor("PCE_ST_APP.getJoystickState().then(function(s){ return s.port1 === 0x81; })", 5000, "up + fire after the restart");
  await page.close();
});

test("on a phone, the action bar shows one input device at a time", async function () {
  const page = await openPage();
  await page.setViewport(420, 800, true);
  await page.sleep(500);
  const hidden = function (id) { return page.evaluate("document.getElementById('" + id + "').hidden"); };
  await page.evaluate("document.querySelector('[data-mobile-input=keyboard]').click(); true");
  assert.strictEqual(await hidden("keyboardPanel"), false);
  assert.strictEqual(await hidden("joystickPanel"), true);
  await page.evaluate("document.querySelector('[data-mobile-input=joystick]').click(); true");
  assert.strictEqual(await hidden("joystickPanel"), false);
  assert.strictEqual(await hidden("keyboardPanel"), true, "the keyboard is hidden when the joystick is shown");
  await page.evaluate("document.querySelector('[data-mobile-input=joystick]').click(); true");
  assert.strictEqual(await hidden("joystickPanel"), true);
  await page.close();
});

test("touch works as a trackpad: dragging moves the TOS cursor", async function () {
  const page = await openPage();
  await reachDesktop(page);
  const box = await page.evaluate("(function(){var r=document.getElementById('screen').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
  await page.setViewport(1300, 900, true);
  await page.sleep(500);
  await page.evaluate("__shot()"); await page.evaluate("__mark()");
  await page.touch("touchStart", [{ x: box.x, y: box.y }]);
  for (let i = 1; i <= 10; i++) { await page.touch("touchMove", [{ x: box.x + i * 10, y: box.y + i * 5 }]); await page.sleep(30); }
  await page.touch("touchEnd", []);
  await page.sleep(400);
  await page.evaluate("__shot()");
  const moved = await page.evaluate("__diff(0,0,640,400)");
  assert.ok(moved > 20, "the TOS cursor moved with the touch drag (" + moved + " different pixels)");
  await page.close();
});

test("on a phone-sized screen the mobile tools sheet opens and closes", async function () {
  const page = await openPage();
  await page.setViewport(420, 800, true);
  await page.sleep(500);
  assert.strictEqual(await page.evaluate("getComputedStyle(document.getElementById('mobileActionBar')).display !== 'none'"), true, "the mobile action bar is visible");
  await page.evaluate("__click('mobileToolsButton')");
  assert.strictEqual(await page.evaluate("document.getElementById('mobileToolsSheet').hidden"), false);
  await page.evaluate("__click('mobileToolsClose')");
  assert.strictEqual(await page.evaluate("document.getElementById('mobileToolsSheet').hidden"), true);
  await page.close();
});

test("the ROM notice exists, is wired up and stays hidden while a ROM is loaded", async function () {
  const page = await openPage();
  const info = await page.evaluate(`({
    hasNotice: !!document.getElementById('romNotice'),
    hidden: document.getElementById('romNotice').hidden,
    title: document.getElementById('romNoticeTitle').textContent,
  })`);
  assert.strictEqual(info.hasNotice, true);
  assert.strictEqual(info.hidden, true, "hidden while a ROM is loaded");
  assert.strictEqual(info.title, "System ROM required");
  await page.close();
});

test("the Work layout shows the floppy library: upload, mount in A:, search, trash", async function () {
  const page = await openPage();
  const tag = "W" + Date.now().toString(36).toUpperCase().slice(-7);
  // The page opens in the Work layout: switch to Emulation first to see the panel appear.
  await page.evaluate("__click('btnLayoutEmulation')");
  assert.strictEqual(await page.evaluate("document.querySelector('.layout').dataset.layoutScheme"), "emulation");
  assert.strictEqual(await page.evaluate("document.getElementById('diskLibraryPanel').hidden"), true, "hidden in the Emulation layout");
  await page.evaluate("__click('btnLayoutWork')");
  assert.strictEqual(await page.evaluate("document.querySelector('.layout').dataset.layoutScheme"), "work");
  assert.strictEqual(await page.evaluate("document.getElementById('diskLibraryPanel').hidden"), false);
  assert.strictEqual(await page.evaluate("getComputedStyle(document.getElementById('layoutSplitter')).display"), "flex");
  // Upload two files through the panel's input.
  const img = makeBlankST("UPLOAD", [{ name: "A.TXT", data: "x" }]);
  const upload = "(function(){var dt=new DataTransfer();" +
    "dt.items.add(new File([Uint8Array.from(atob('" + img.toString("base64") + "'),function(c){return c.charCodeAt(0);})],'" + tag + ".st'));" +
    "dt.items.add(new File([new Uint8Array([0x60,0x1a,0,0])],'" + tag + "P.prg'));" +
    "var i=document.querySelector('.disklib-upload-input');i.files=dt.files;i.dispatchEvent(new Event('change'));return true;})()";
  await page.evaluate(upload);
  const rows = "Array.from(document.querySelectorAll('.disklib-list .disklib-row')).filter(function(r){return r.textContent.indexOf('" + tag + "')>=0;})";
  await page.waitFor(rows + ".length === 2", 5000, "two rows in the list");
  await page.screenshot("/tmp/pce-st-library.png");
  // Mount the floppy in A: with its checkbox.
  await page.evaluate("(function(){var r=" + rows + ".filter(function(r){return r.textContent.indexOf('" + tag + ".st')>=0;})[0];r.querySelectorAll('.disklib-drive-chk')[0].click();return true;})()");
  await page.waitFor("PCE_ST_APP.hasMountedFloppy(0)", 5000, "mounted in A:");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getFloppyInfo(0).name"), tag + ".st");
  await page.waitFor("document.querySelector('.disklib-mounted-list').textContent.indexOf('A:')>=0", 3000, "the mounted strip shows A:");
  // The search filters by name.
  await page.evaluate("(function(){var i=document.querySelector('.disklib-search-input');i.value='" + tag + "P';i.dispatchEvent(new Event('input'));return true;})()");
  await page.waitFor("Array.from(document.querySelectorAll('.disklib-list .disklib-row')).length === 1", 3000, "search narrows the list");
  await page.evaluate("(function(){var i=document.querySelector('.disklib-search-input');i.value='';i.dispatchEvent(new Event('input'));return true;})()");
  // Delete with the confirm dialog accepted: the entries go to the trash.
  await page.evaluate("window.confirm = function(){return true;}; true");
  await page.evaluate("PCE_ST_LIBRARY.unmountFile(PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='" + tag + ".st';})[0].id)");
  await page.evaluate("Promise.all(PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name.indexOf('" + tag + "')===0;}).map(function(f){return PCE_ST_LIBRARY.deleteFile(f.id);}))");
  assert.strictEqual(await page.evaluate("PCE_ST_LIBRARY.listTrash().filter(function(f){return f.name.indexOf('" + tag + "')===0;}).length"), 2);
  await page.evaluate("Promise.all(PCE_ST_LIBRARY.listTrash().filter(function(f){return f.name.indexOf('" + tag + "')===0;}).map(function(f){return PCE_ST_LIBRARY.purgeTrash(f.id);}))");
  // The layout choice is remembered.
  assert.strictEqual(await page.evaluate("localStorage.getItem('pce_st_layout_scheme')"), "work");
  await page.close();
});

test("a library hidden with its button stays hidden when the screen is clicked", async function () {
  const page = await openPage();
  await page.evaluate("__click('btnLayoutWork')");
  const state = "JSON.stringify([document.getElementById('diskLibraryPanel').hidden, document.getElementById('btnDiskLibrary').classList.contains('active')])";
  assert.strictEqual(await page.evaluate(state), "[false,true]", "the Work layout shows the library");
  await clickAt(page, await centerOf(page, "#btnDiskLibrary"));
  assert.strictEqual(await page.evaluate(state), "[true,false]", "the button hides it");

  // A click on the screen (it captures the mouse), and one on the empty area next to it.
  await lockPointer(page);
  await page.evaluate("document.exitPointerLock(); true");
  await clickAt(page, await page.evaluate("(function(){var r=document.querySelector('main.layout').getBoundingClientRect();return {x:r.right-3,y:r.bottom-3};})()"));

  assert.strictEqual(await page.evaluate(state), "[true,false]", "still hidden");
  assert.strictEqual(await page.evaluate("document.querySelector('main.layout').hasAttribute('aria-pressed')"), false, "the layout is not a button");
  await page.close();
});

test("the splitter resizes the library column", async function () {
  const page = await openPage();
  await page.evaluate("__click('btnLayoutWork')");
  const before = await page.evaluate("document.getElementById('diskLibraryPanel').getBoundingClientRect().width");
  const box = await centerOf(page, "#layoutSplitter");
  await page.mouse("mouseMoved", box.x, box.y);
  await page.mouse("mousePressed", box.x, box.y, "left");
  await page.mouse("mouseMoved", box.x + 120, box.y);
  await page.mouse("mouseReleased", box.x + 120, box.y, "left");
  const after = await page.evaluate("document.getElementById('diskLibraryPanel').getBoundingClientRect().width");
  assert.ok(after > before + 60, "the column grew (" + before + " -> " + after + ")");
  await page.close();
});

test("on a phone the library opens as a full-screen sheet and the backdrop closes it", async function () {
  const page = await openPage();
  await page.setViewport(390, 780, true);
  await page.sleep(400);
  await page.evaluate("__click('mobileToolsButton')");
  await page.evaluate("document.querySelector('[data-mobile-proxy=btnDiskLibrary]').click()");
  assert.strictEqual(await page.evaluate("document.getElementById('diskLibraryPanel').hidden"), false);
  assert.strictEqual(await page.evaluate("document.body.classList.contains('mobile-panel-open')"), true);
  assert.strictEqual(await page.evaluate("getComputedStyle(document.querySelector('.layoutTools')).display"), "grid");
  await page.evaluate("document.getElementById('mobilePanelBackdrop').click()");
  assert.strictEqual(await page.evaluate("document.getElementById('diskLibraryPanel').hidden"), true);
  assert.strictEqual(await page.evaluate("document.body.classList.contains('mobile-panel-open')"), false);
  await page.close();
});

test("crossing the phone breakpoint applies the Work layout again: no library sheet on a phone, the library back on a desktop", async function () {
  const page = await openPage();
  const state = "({ hidden: document.getElementById('diskLibraryPanel').hidden, sheet: document.body.classList.contains('mobile-panel-open') })";
  assert.deepStrictEqual(await page.evaluate(state), { hidden: false, sheet: false }, "desktop, Work layout");
  await page.setViewport(390, 780, true);
  await page.waitFor("document.getElementById('diskLibraryPanel').hidden", 5000, "library closed on the phone");
  assert.deepStrictEqual(await page.evaluate(state), { hidden: true, sheet: false }, "phone");
  await page.setViewport(1000, 900, false);
  await page.waitFor("!document.getElementById('diskLibraryPanel').hidden", 5000, "library back on the desktop");
  assert.deepStrictEqual(await page.evaluate(state), { hidden: false, sheet: false }, "desktop again");
  await page.close();
});

test("a loaded ROM is kept in the ROM library and chosen again after a reload", async function () {
  const page = await openPage();
  const rom = fs.readFileSync(path.join(__dirname, "..", "..", "roms", "emutos", "etos192us.img"));
  assert.strictEqual(await page.evaluate("document.getElementById('romSelect').options.length"), 1);
  await page.evaluate(pickFile("romInput", rom, "kept_tos.img"));
  await page.waitFor("document.getElementById('romName').textContent === 'kept_tos'", 15000, "ROM label");
  await page.waitFor("document.getElementById('romSelect').value === 'kept_tos'", 5000, "ROM listed and selected");
  assert.strictEqual(await page.evaluate("document.getElementById('btnRemoveRom').disabled"), false);
  await page.close(true);
  const again = await openPage();
  assert.strictEqual(await again.evaluate("document.getElementById('romName').textContent"), "kept_tos", "the stored ROM is used");
  await again.waitFor("document.getElementById('romSelect').value === 'kept_tos'", 5000, "ROM selected again");
  // Back to the built-in ROM, then remove the stored one.
  await again.evaluate("__select('romSelect', '')");
  await again.waitFor("document.getElementById('romName').textContent === 'EmuTOS'", 15000, "built-in ROM");
  await again.evaluate("__select('romSelect', 'kept_tos')");
  await again.waitFor("document.getElementById('romName').textContent === 'kept_tos'", 15000, "stored ROM");
  await again.evaluate("__click('btnRemoveRom')");
  await again.waitFor("document.getElementById('romName').textContent === 'EmuTOS' && document.getElementById('romSelect').options.length === 1", 15000, "ROM removed");
  await again.close();
});

test("the floppies mounted in A: and B: come back after a reload", async function () {
  const page = await openPage();
  const img = makeBlankST("KEEP", [{ name: "K.TXT", data: "keep" }]);
  await page.evaluate(pickFile("disk1", img, "keep_me.st"));
  await page.waitFor("PCE_ST_APP.hasMountedFloppy(0)", 5000, "mounted through the toolbar");
  assert.strictEqual(await page.evaluate("PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='keep_me.st'&&f.mountedSlot===0;}).length"), 1, "the toolbar goes through the library");
  await page.sleep(500);                       // let the library finish writing to IndexedDB
  await page.close(true);
  const again = await openPage();
  await again.waitFor("PCE_ST_APP.hasMountedFloppy(0)", 8000, "floppy restored in A:");
  assert.strictEqual(await again.evaluate("PCE_ST_APP.getFloppyInfo(0).name"), "keep_me.st");
  // Opening the same file name again adds a revision instead of failing.
  await again.evaluate(pickFile("disk1", makeBlankST("KEEP2", []), "keep_me.st"));
  await again.waitFor("PCE_ST_LIBRARY.listRevisions(PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='keep_me.st';})[0].id).length === 2", 5000, "second revision");
  await again.sleep(500);                      // let the library finish writing before the data is cleared
  await again.close();
});

test("a Pasti .stx floppy opens read-only: it is mounted as it is and no revision is created", async function () {
  const page = await openPage();
  const stx = stFromToStx(makeBlankST("PASTI", [{ name: "HELLO.TXT", data: "from a stx" }]));
  await page.evaluate(pickFile("disk1", stx, "pasti_game.stx"));
  await page.waitFor("PCE_ST_APP.hasMountedFloppy(0)", 5000, "the .stx is mounted through the toolbar");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getFloppyInfo(0).name"), "pasti_game.stx", "the name keeps .stx (it is not converted to .st)");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getFloppyInfo(0).readOnly"), true);
  assert.strictEqual(await page.evaluate("PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='pasti_game.stx'&&f.format==='stx'&&f.mountedSlot===0;}).length"), 1, "the library holds a .stx entry mounted in A:");
  assert.ok(await page.evaluate("document.getElementById('btnSaveFloppy').title.indexOf('read-only')>=0"), "the save button says it is read-only");
  const r = await page.evaluate("PCE_ST_APP.flushFloppy(0).then(function(f){return {n:f.bytes.length,name:f.name,sum:f.bytes.reduce(function(a,b){return (a*31+b)>>>0;},0)};})");
  let sum = 0;
  for (let i = 0; i < stx.length; i++) sum = (sum * 31 + stx[i]) >>> 0;
  assert.strictEqual(r.n, stx.length, "the image is not truncated");
  assert.strictEqual(r.name, "pasti_game.stx");
  assert.strictEqual(r.sum, sum, "the original bytes come back");
  await page.sleep(2500);                       // longer than the library's save delay
  assert.strictEqual(await page.evaluate("PCE_ST_LIBRARY.listRevisions(PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='pasti_game.stx';})[0].id).length"), 1, "no revision was created");
  await page.close();
});

test("the drive LED stays lit while the floppy is being read (the panel is not rebuilt on every event)", async function () {
  const page = await openPage();
  await reachDesktop(page);
  await page.evaluate("__click('btnLayoutWork')");
  const stx = stFromToStx(makeBlankST("LEDTEST", [{ name: "HELLO.TXT", data: "x" }]));
  await page.evaluate(pickFile("disk1", stx, "led_test.stx"));
  await page.waitFor("PCE_ST_APP.hasMountedFloppy(0)", 5000, "the floppy is mounted");
  await page.waitFor("document.querySelector('.disklib-mounted-activity[data-slot=\\'0\\']')", 5000, "the A: LED is in the panel");
  // The machine is stepped by hand in small chunks (one event per chunk): opening A: reads the disk.
  // After each activity event, the LED element must be the one marked at the first event and lit.
  const r = await page.evaluate("(async function(){var A=PCE_ST_APP;await A.pause();var f=function(n){return A.stepFrames(n);};" +
    "var led=function(){return document.querySelector('.disklib-mounted-activity[data-slot=\\'0\\']');};" +
    "window.__led=[];window.__raw=0;window.__noled=0;A.onDiskActivity(function(){window.__raw++;var el=led();if(!el){window.__noled++;return;}if(!el.__marked){el.__marked=true;return;}window.__led.push(!!el.isConnected&&el.classList.contains('active'));});" +
    "await f(20);for(var i=0;i<6;i++){A.mouse(-50,-28,0);await f(2);} A.mouse(15,6,0); await f(8);" +
    "for(var k=0;k<2;k++){A.mouse(0,0,1);await f(2);A.mouse(0,0,0);await f(3);} for(var j=0;j<150;j++){await f(2);}" +
    "return {raw:window.__raw,noLed:window.__noled,events:window.__led.length,lit:window.__led.filter(Boolean).length};})()");
  assert.ok(r.events >= 3, "several activity events arrived: " + JSON.stringify(r));
  assert.strictEqual(r.lit, r.events, "the same LED element stayed lit through every event: " + JSON.stringify(r));
  await page.evaluate("PCE_ST_APP.start()");
  await page.evaluate("PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='led_test.stx';}).forEach(function(f){PCE_ST_LIBRARY.deleteFile(f.id);})");
  await page.close();
});

test("a change the guest makes to a mounted floppy is saved in the library", async function () {
  const page = await openPage();
  await reachDesktop(page);
  const tag = "G" + Date.now().toString(36).toUpperCase().slice(-7);
  const img = makeBlankST("GUEST", [{ name: "HELLO.TXT", data: "hello" }]);
  await page.evaluate("(async function(){var f=await PCE_ST_LIBRARY.addFile('" + tag + ".ST', Uint8Array.from(atob('" + img.toString("base64") + "'),function(c){return c.charCodeAt(0);}));" +
    "await PCE_ST_LIBRARY.mountFile(f.id,0); window.__gid=f.id; return true;})()");
  // Drive the desktop with the clock stopped between inputs (as the core tests do):
  // open A:, create a folder named X (Ctrl+N), then let the machine run again.
  await page.evaluate("(async function(){var A=PCE_ST_APP;await A.pause();var f=function(n){return A.stepFrames(n);};" +
    "window.__act=[];A.onDiskActivity(function(a){window.__act.push(a.deviceSlot+a.operation);});await f(20);" +
    "for(var i=0;i<6;i++){A.mouse(-50,-28,0);await f(2);} A.mouse(15,6,0); await f(8);" +
    "for(var k=0;k<2;k++){A.mouse(0,0,1);await f(2);A.mouse(0,0,0);await f(3);} await f(200);" +
    "var press=async function(c){A.onKeyDown(c);await f(4);A.onKeyUp(c);await f(4);};" +
    "A.onKeyDown('ControlLeft'); await f(3); await press('KeyN'); A.onKeyUp('ControlLeft'); await f(60);" +
    "await press('KeyX'); await press('Enter'); await f(1200); await A.start(); return true;})()");
  try {
    await page.waitFor("PCE_ST_LIBRARY.listRevisions(window.__gid).length >= 2", 60000, "the guest's change became a revision");
  } catch (err) {
    await page.screenshot("/tmp/pce-st-guest.png");
    console.log(JSON.stringify(await page.evaluate("[PCE_ST_APP.getFloppyInfo(0), PCE_ST_APP.getStats()]")));
    throw err;
  }
  // The guest keeps writing for a while; the library follows it. Wait for the end state.
  let names = [];
  for (let i = 0; i < 40; i++) {
    const bytes = await page.evaluate("PCE_ST_LIBRARY.downloadFile(window.__gid).then(function(r){return Array.from(new Uint8Array(r.buffer));})");
    names = listRoot(Buffer.from(bytes)).map(function (e) { return e.name; }).sort();
    if (names.length === 2) break;
    await page.sleep(1000);
  }
  if (names.length !== 2) {
    await page.screenshot("/tmp/pce-st-guest.png");
    console.log("diagnostics:", JSON.stringify(await page.evaluate("[PCE_ST_APP.getFloppyInfo(0), PCE_ST_LIBRARY.listRevisions(window.__gid).length, PCE_ST_LIBRARY.listFiles().map(function(f){return [f.name,f.mountedSlot,f.dirty];})]")));
    const image = await page.evaluate("PCE_ST_APP.flushFloppy(0).then(function(f){return Array.from(f.bytes);})");
    console.log("machine floppy root:", JSON.stringify(listRoot(Buffer.from(image))));
  }
  assert.deepStrictEqual(names, ["HELLO.TXT", "X"]);
  // The drive LED follows the controller: reading the directory and writing the folder.
  const acts = await page.evaluate("window.__act");
  assert.ok(acts.indexOf("0read") >= 0 && acts.indexOf("0write") >= 0, "disk activity was reported: " + JSON.stringify(acts.slice(0, 5)));
  await page.evaluate("PCE_ST_LIBRARY.unmountFile(window.__gid).then(function(){return PCE_ST_LIBRARY.deleteFile(window.__gid);})");
  await page.close();
});

test("an MSA image is uploaded as a floppy and its files can be viewed and previewed", async function () {
  const page = await openPage();
  const tag = "M" + Date.now().toString(36).toUpperCase().slice(-7);
  const raw = makeBlankST("MSATEST", [{ name: "NOTE.TXT", data: "hello from msa" }]);
  // An uncompressed MSA: header, then every track as a 2-byte length and its bytes.
  const parts = [Buffer.from([0x0e, 0x0f, 0, 9, 0, 1, 0, 0, 0, 79])];
  for (let t = 0; t < 160; t++) {
    const len = Buffer.alloc(2); len.writeUInt16BE(4608, 0);
    parts.push(len, raw.subarray(t * 4608, (t + 1) * 4608));
  }
  const msa = Buffer.concat(parts);
  await page.evaluate("__click('btnLayoutWork')");
  await page.evaluate("(function(){var dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob('" + msa.toString("base64") + "'),function(c){return c.charCodeAt(0);})],'" + tag + ".msa'));" +
    "var i=document.querySelector('.disklib-upload-input');i.files=dt.files;i.dispatchEvent(new Event('change'));return true;})()");
  const row = "Array.from(document.querySelectorAll('.disklib-list .disklib-row')).filter(function(r){return r.textContent.indexOf('" + tag + ".st')>=0;})[0]";
  await page.waitFor(row, 5000, "the MSA became a .st entry");
  await page.evaluate(row + ".querySelector('[aria-label=\\'View the files on the floppy\\']').click()");
  await page.waitFor("!document.querySelector('.disklib-atr-view').hidden && document.querySelector('.disklib-atr-list').textContent.indexOf('NOTE.TXT')>=0", 5000, "the contents view lists NOTE.TXT");
  assert.ok(await page.evaluate("document.querySelector('.disklib-atr-info').textContent.indexOf('Label: MSATEST')>=0"), "the label is shown");
  await page.evaluate("document.querySelector('.disklib-atr-row [aria-label=\\'Preview NOTE.TXT\\']').click()");
  assert.ok(await page.evaluate("document.querySelector('.disklib-atr-preview-text').textContent.indexOf('hello from msa')>=0"), "the preview shows the text");
  await page.screenshot("/tmp/pce-st-contents.png");
  await page.evaluate("document.querySelector('.disklib-atr-back-btn').click()");
  assert.strictEqual(await page.evaluate("document.querySelector('.disklib-atr-view').hidden"), true);
  await page.evaluate("PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name.indexOf('" + tag + "')===0;}).forEach(function(f){PCE_ST_LIBRARY.deleteFile(f.id);})");
  await page.close();
});

test("a library exported as a package can be imported again through the panel", async function () {
  const page = await openPage();
  const tag = "P" + Date.now().toString(36).toUpperCase().slice(-7);
  await page.evaluate("__click('btnLayoutWork')");
  await page.evaluate("(async function(){var L=PCE_ST_LIBRARY;var f=await L.addFile('" + tag + ".ST',PCE_STImage.createFloppy({label:'PKG',files:[{name:'A.TXT',data:new Uint8Array([65])}]}));" +
    "var e=await L.exportPackage({fileName:'x.pcest'});window.__pkg=new Uint8Array(e.buffer);" +
    "await L.deleteFile(f.id);await L.purgeTrash(L.listTrash().filter(function(t){return t.name==='" + tag + ".ST';})[0].id);return true;})()");
  assert.strictEqual(await page.evaluate("PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='" + tag + ".ST';}).length"), 0);
  await page.evaluate("window.confirm=function(){return true;};(function(){var dt=new DataTransfer();dt.items.add(new File([window.__pkg],'x.pcest'));" +
    "var i=document.querySelector('.disklib-import-input');i.files=dt.files;i.dispatchEvent(new Event('change'));return true;})()");
  await page.waitFor("PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='" + tag + ".ST';}).length===1", 8000, "the entry is back after the import");
  const report = await page.evaluate("PCE_ST_LIBRARY.verifyFile(PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='" + tag + ".ST';})[0].id).then(function(r){return r.valid;})");
  assert.strictEqual(report, true, "the imported floppy is intact");
  await page.evaluate("PCE_ST_LIBRARY.listFiles().forEach(function(f){PCE_ST_LIBRARY.deleteFile(f.id);})");
  await page.close();
});

test("the snapshot panel saves and restores the whole machine (quick slot and file)", async function () {
  const page = await openPage();
  await page.evaluate("__click('btnSnapshots')");
  assert.strictEqual(await page.evaluate("document.getElementById('snapshotPanel').hidden"), false);
  const peek = "PCE_ST_APP.readMemory(0x20000, 4).then(function(b){return Array.from(b);})";
  await page.evaluate("PCE_ST_APP.writeMemory(0x20000, [1, 2, 3, 4])");
  await page.evaluate("document.querySelector('.snapshot-save-btn').click()");
  await page.waitFor("document.querySelector('.snapshot-status').textContent.indexOf('saved')>=0", 15000, "snapshot saved");
  assert.strictEqual(await page.evaluate("document.querySelector('.snapshot-slot-state').textContent"), "Saved");
  assert.strictEqual(await page.evaluate("document.querySelector('.snapshot-load-btn').disabled"), false);
  await page.evaluate("PCE_ST_APP.writeMemory(0x20000, [9, 9, 9, 9])");
  assert.deepStrictEqual(await page.evaluate(peek), [9, 9, 9, 9]);
  await page.evaluate("document.querySelector('.snapshot-load-btn').click()");
  await page.waitFor("document.querySelector('.snapshot-status').textContent.indexOf('restored')>=0", 15000, "snapshot restored");
  assert.deepStrictEqual(await page.evaluate(peek), [1, 2, 3, 4], "the quick slot restores the memory");
  // File round trip: encode what the panel would export and import it through the input.
  await page.evaluate("PCE_ST_APP.writeMemory(0x20000, [5, 6, 7, 8])");
  await page.evaluate("(async function(){var s=await PCE_ST_APP.saveSnapshot();window.__file=await PCE_STSnapshot.encode({config:s.config,romLabel:'EmuTOS',memory:s.memory,floppies:s.floppies});return true;})()");
  await page.evaluate("PCE_ST_APP.writeMemory(0x20000, [0, 0, 0, 0])");
  await page.evaluate("(function(){var dt=new DataTransfer();dt.items.add(new File([window.__file],'x.pcestsnap'));var i=document.querySelector('.snapshot-import-input');i.files=dt.files;i.dispatchEvent(new Event('change'));return true;})()");
  await page.waitFor("document.querySelector('.snapshot-status').textContent.indexOf('imported')>=0", 15000, "snapshot imported");
  assert.deepStrictEqual(await page.evaluate(peek), [5, 6, 7, 8], "the file restores the memory");
  // A snapshot from another ROM is refused with a clear message.
  await page.evaluate("(async function(){var s=await PCE_ST_APP.saveSnapshot();window.__other=await PCE_STSnapshot.encode({config:s.config,romLabel:'Other TOS',memory:s.memory,floppies:s.floppies});return true;})()");
  await page.evaluate("(function(){var dt=new DataTransfer();dt.items.add(new File([window.__other],'y.pcestsnap'));var i=document.querySelector('.snapshot-import-input');i.files=dt.files;i.dispatchEvent(new Event('change'));return true;})()");
  await page.waitFor("document.querySelector('.snapshot-status').textContent.indexOf('needs the ROM')>=0", 15000, "ROM mismatch message");
  await page.close();
});

test("a physical gamepad drives the joystick, even with the on-screen joystick hidden", async function () {
  const page = await openPage();
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getJoystickEnabled()"), false);
  await page.evaluate("window.__pad = { connected: true, axes: [0, 0], buttons: [{pressed:false,value:0}] };" +
    "navigator.getGamepads = function(){ return [window.__pad]; };" +
    "window.dispatchEvent(new Event('gamepadconnected')); true");
  await page.sleep(200);
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getJoystickEnabled()"), false, "an idle pad changes nothing");
  await page.evaluate("window.__pad.axes = [-1, 0]; window.__pad.buttons = [{pressed:true,value:1}]; true");
  await page.waitFor("PCE_ST_APP.getJoystickEnabled()", 3000, "using the pad turns the joystick mode on");
  await page.waitFor("PCE_ST_APP.getJoystickState().then(function(s){return (s.port1 & 0x84) === 0x84;})", 3000, "left + fire reach the machine");
  assert.strictEqual(await page.evaluate("document.getElementById('joystickPanel').hidden"), true, "the panel stays hidden");
  await page.evaluate("window.__pad.axes = [0, 0]; window.__pad.buttons = [{pressed:false,value:0}]; true");
  await page.waitFor("PCE_ST_APP.getJoystickState().then(function(s){return (s.port1 & 0x84) === 0;})", 3000, "released");
  await page.close();
});

test("remote sync: the panel connects to a WebDAV server and uploads the library", async function () {
  const { startServer } = require("../library/remote_test_support.js");
  const remote = await startServer({ cors: true });
  const page = await openPage();
  try {
    const tag = "R" + Date.now().toString(36).toUpperCase().slice(-7);
    await page.evaluate("__click('btnLayoutWork')");
    assert.strictEqual(await page.evaluate("document.querySelector('.disklib-remote-label').textContent"), "Configure");
    await page.evaluate("PCE_ST_LIBRARY.addFile('" + tag + ".ST', PCE_STImage.createFloppy({label:'REMOTE'}))");
    await page.evaluate("document.querySelector('.disklib-remote-btn').click()");
    assert.strictEqual(await page.evaluate("document.querySelector('.remoteSyncDialog').open"), true, "the connection dialog opens");
    await page.evaluate("(function(){var d=document.querySelector('.remoteSyncDialog');" +
      "function set(c,v){var e=d.querySelector(c);e.value=v;e.dispatchEvent(new Event('input'));}" +
      "set('.remote-url','" + remote.url + "');set('.remote-user','leo');set('.remote-password','secret');" +
      "var sc=d.querySelector('.remote-scope');sc.value='library';sc.dispatchEvent(new Event('change'));" +
      "d.querySelector('.remote-connect').click();return true;})()");
    await page.waitFor("document.querySelector('.disklib-remote-label').textContent === 'Sync'", 15000, "connected");
    // The first sync happens on connect; wait for the manifest to appear on the server.
    let found = false;
    for (let i = 0; i < 30 && !found; i++) { found = remote.files.has("library.json"); if (!found) await page.sleep(500); }
    if (!found) {
      await page.evaluate("document.querySelector('.disklib-remote-btn').click()");
      for (let i = 0; i < 30 && !found; i++) { found = remote.files.has("library.json"); if (!found) await page.sleep(500); }
    }
    assert.ok(found, "library.json reached the server");
    const manifest = JSON.parse(remote.files.get("library.json").body.toString());
    assert.ok(manifest.library.some(function (e) { return e.name === tag + ".ST"; }), "the floppy is in the remote manifest");
    assert.ok(Array.from(remote.files.keys()).some(function (n) { return n.indexOf("blobs/") === 0; }), "its content is a blob");
    await page.evaluate("PCE_ST_LIBRARY.listFiles().forEach(function(f){PCE_ST_LIBRARY.deleteFile(f.id);})");
  } finally {
    await page.close();
    remote.server.close();
  }
});

test("hard disks go to the server by hand, ask before overwriting, and come back as a new disk", async function () {
  const { startServer } = require("../library/remote_test_support.js");
  const crypto = require("node:crypto");
  const remote = await startServer({ cors: true });
  const page = await openPage();
  const SHA = function (expr) {
    return "Promise.resolve(" + expr + ").then(function(b){return crypto.subtle.digest('SHA-256',b);})" +
      ".then(function(h){return Array.from(new Uint8Array(h)).map(function(x){return x.toString(16).padStart(2,'0');}).join('');})";
  };
  const serverSha = function () { return crypto.createHash("sha256").update(remote.files.get("harddisks/Work.img").body).digest("hex"); };
  const status = "document.querySelector('#hardDiskPanel .hd-status').textContent";
  try {
    await page.evaluate("__click('btnHardDisks')");
    await page.evaluate("(function(){var p=document.getElementById('hardDiskPanel');p.querySelector('.hd-new-name').value='Work.img';p.querySelector('.hd-size').value='8';p.querySelector('.hd-create').click();return true;})()");
    await page.waitFor(hdItemButton("Work.img", "hd-to-server") + " !== undefined", 5000, "the disk is listed");
    assert.deepStrictEqual(await page.evaluate("[document.querySelector('#hardDiskPanel .hd-from-server').disabled, " + hdItemButton("Work.img", "hd-to-server") + ".disabled]"),
      [true, true], "no server buttons before remote sync is connected");

    await page.evaluate("document.querySelector('.disklib-remote-btn').click()");
    await page.evaluate("(function(){var d=document.querySelector('.remoteSyncDialog');" +
      "function set(c,v){var e=d.querySelector(c);e.value=v;e.dispatchEvent(new Event('input'));}" +
      "set('.remote-url','" + remote.url + "');set('.remote-user','leo');set('.remote-password','secret');" +
      "d.querySelector('.remote-connect').click();return true;})()");
    await page.waitFor("!document.querySelector('#hardDiskPanel .hd-from-server').disabled && !" + hdItemButton("Work.img", "hd-to-server") + ".disabled", 15000, "server buttons enabled once connected");

    // A new upload creates harddisks/Work.img with the library's bytes.
    await page.evaluate(hdItemButton("Work.img", "hd-to-server") + ".click()");
    await page.waitFor(status + " === 'Uploaded Work.img on the server.'", 15000, "uploaded");
    const id = "PCE_ST_HD_LIBRARY.list().then(function(l){return l.filter(function(d){return d.name==='Work.img';})[0].id;})";
    const librarySha = SHA(id + ".then(function(i){return PCE_ST_HD_LIBRARY.get(i);}).then(function(r){return r.bytes;})");
    assert.strictEqual(serverSha(), await page.evaluate(librarySha));

    // Same name again: the user is asked; No leaves the server alone.
    const puts = remote.stats.puts;
    await page.evaluate("window.confirm=function(m){window.__asked=m;return false;};" + hdItemButton("Work.img", "hd-to-server") + ".click()");
    await page.waitFor(status + " === 'Not uploaded: the server keeps its Work.img.'", 15000, "declined");
    assert.match(await page.evaluate("window.__asked"), /already has Work\.img \(8 MB,/);
    assert.strictEqual(remote.stats.puts, puts, "nothing was written");

    // The disk changes in the library; Yes replaces the server's copy.
    await page.evaluate(id + ".then(function(i){return PCE_ST_HD_LIBRARY.get(i).then(function(r){var b=new Uint8Array(r.bytes);b[b.length-1]=0x5a;return PCE_ST_HD_LIBRARY.save(i,b);});})");
    await page.evaluate("window.confirm=function(){return true;};" + hdItemButton("Work.img", "hd-to-server") + ".click()");
    await page.waitFor(status + " === 'Replaced Work.img on the server.'", 15000, "replaced");
    assert.strictEqual(remote.files.get("harddisks/Work.img").body[8 * 1024 * 1024 - 1], 0x5a);
    assert.strictEqual(serverSha(), await page.evaluate(librarySha));

    // From server lists the folder; adding the disk makes a new library disk with its bytes.
    await page.evaluate("document.querySelector('#hardDiskPanel .hd-from-server').click()");
    await page.waitFor("document.querySelector('#hardDiskPanel .hd-server-dialog').open", 15000, "the server dialog");
    assert.deepStrictEqual(await page.evaluate("Array.from(document.querySelectorAll('#hardDiskPanel .hd-server-item')).map(function(li){return [li.querySelector('.hd-item-name').textContent, li.querySelector('.hd-item-meta').textContent.split('  |  ')[0]];})"),
      [["Work.img", "8 MB"]]);
    await page.evaluate("document.querySelector('#hardDiskPanel .hd-server-item .hd-server-add').click()");
    await page.waitFor(status + " === 'Added Work (2).img from the server.'", 15000, "added from the server");
    assert.strictEqual(await page.evaluate("document.querySelector('#hardDiskPanel .hd-server-dialog').open"), false);
    assert.deepStrictEqual(await page.evaluate(HD_LIST), ["Work (2).img", "Work.img"]);
    const copySha = SHA("PCE_ST_HD_LIBRARY.list().then(function(l){return PCE_ST_HD_LIBRARY.get(l.filter(function(d){return d.name==='Work (2).img';})[0].id);}).then(function(r){return r.bytes;})");
    assert.strictEqual(await page.evaluate(copySha), serverSha());
    await noPageErrors(page);
  } finally {
    await page.close();
    remote.server.close();
  }
});

test("a floppy can be built from loose files and from a folder, and mounted", async function () {
  const page = await openPage();
  const tag = "B" + Date.now().toString(36).toUpperCase().slice(-6);
  await page.evaluate("__click('btnLayoutWork')");
  await page.evaluate("window.prompt = function(){ return '" + tag + "'; }; true");
  // Loose files: a program and a data file together.
  await page.evaluate("(function(){var dt=new DataTransfer();dt.items.add(new File([new Uint8Array([0x60,0x1a,0,0])],'GAME.PRG'));dt.items.add(new File(['level one'],'LEVEL.DAT'));" +
    "var i=document.querySelector('.disklib-from-files-input');i.files=dt.files;i.dispatchEvent(new Event('change'));return true;})()");
  await page.waitFor("PCE_ST_LIBRARY.listFiles().some(function(f){return f.name==='" + tag + ".st';})", 5000, "the floppy exists");
  // A folder: files carry their relative paths.
  await page.evaluate("window.prompt = function(){ return '" + tag + "F'; }; (function(){var dt=new DataTransfer();" +
    "var a=new File(['x'],'RUN.PRG');Object.defineProperty(a,'webkitRelativePath',{value:'mygame/RUN.PRG'});" +
    "var b=new File(['y'],'MAP.DAT');Object.defineProperty(b,'webkitRelativePath',{value:'mygame/data/MAP.DAT'});dt.items.add(a);dt.items.add(b);" +
    "var i=document.querySelector('.disklib-from-folder-input');i.files=dt.files;i.dispatchEvent(new Event('change'));return true;})()");
  await page.waitFor("PCE_ST_LIBRARY.listFiles().some(function(f){return f.name==='" + tag + "F.st';})", 5000, "the folder floppy exists");
  const listing = "PCE_ST_LIBRARY.downloadFile(PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='%N';})[0].id).then(function(r){return PCE_STImage.verify(new Uint8Array(r.buffer)).files.map(function(f){return f.path;}).sort();})";
  assert.deepStrictEqual(await page.evaluate(listing.replace("%N", tag + ".st")), ["GAME.PRG", "LEVEL.DAT"]);
  assert.deepStrictEqual(await page.evaluate(listing.replace("%N", tag + "F.st")), ["DATA/MAP.DAT", "RUN.PRG"], "the folder's name is dropped, its structure kept");
  // It mounts like any floppy.
  await page.evaluate("PCE_ST_LIBRARY.mountFile(PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name==='" + tag + ".st';})[0].id, 1)");
  assert.strictEqual(await page.evaluate("PCE_ST_APP.getFloppyInfo(1).name"), tag + ".st");
  await page.evaluate("PCE_ST_LIBRARY.listFiles().forEach(function(f){PCE_ST_LIBRARY.deleteFile(f.id);})");
  await page.close();
});

// The paths on a library floppy (verify() walks every folder), sorted.
function floppyPathsExpr(id) {
  return "PCE_ST_LIBRARY.downloadFile(" + id + ").then(function(r){return PCE_STImage.verify(new Uint8Array(r.buffer)).files.map(function(f){return f.path;}).sort();})";
}
// Picks files in a file input; `files` is [[relative path, text]]: a path with a "/" is given
// as webkitRelativePath, as a folder picker does.
function pickFilesExpr(selector, files) {
  return "(function(){var dt=new DataTransfer();" + JSON.stringify(files) + ".forEach(function(f){var p=f[0];var file=new File([f[1]],p.split('/').pop());" +
    "if(p.indexOf('/')>0)Object.defineProperty(file,'webkitRelativePath',{value:p});dt.items.add(file);});" +
    "var i=document.querySelector(" + JSON.stringify(selector) + ");i.files=dt.files;i.dispatchEvent(new Event('change'));return true;})()";
}

test("files and a folder are added to a library floppy from its contents view, asking once before replacing", async function () {
  const page = await openPage();
  const tag = "W" + Date.now().toString(36).toUpperCase().slice(-7);
  await page.evaluate("__click('btnLayoutWork')");
  await page.evaluate("(async function(){var f=await PCE_ST_LIBRARY.addFile('" + tag + ".st', PCE_STImage.createFloppy({label:'WORK',files:[{name:'DOCS/A.TXT',data:new Uint8Array([65])},{name:'README.TXT',data:new TextEncoder().encode('v1')}]}));" +
    "window.__wid=f.id; var p=await PCE_ST_LIBRARY.addFile('" + tag + ".prg', new Uint8Array([0x60,0x1a,0,0])); window.__pid=p.id; return true;})()");
  const row = function (name) {
    return "Array.from(document.querySelectorAll('.disklib-list .disklib-row')).filter(function(r){return r.textContent.indexOf('" + name + "')>=0;})[0]";
  };
  const listed = function (name) { return "document.querySelector('.disklib-atr-list').textContent.indexOf('" + name + "')>=0"; };
  const status = "document.querySelector('.disklib-status').textContent";
  try {
    // A program is shown as a floppy but takes no files.
    await page.waitFor(row(tag + ".prg"), 5000, "the program is listed");
    await page.evaluate(row(tag + ".prg") + ".querySelector('[aria-label=\\'View the files on the floppy\\']').click()");
    await page.waitFor("!document.querySelector('.disklib-atr-view').hidden", 5000, "the program's contents view");
    assert.strictEqual(await page.evaluate("document.querySelector('.disklib-atr-add-files-btn').hidden && document.querySelector('.disklib-atr-add-folder-btn').hidden"), true);
    await page.evaluate("document.querySelector('.disklib-atr-back-btn').click()");

    await page.evaluate(row(tag + ".st") + ".querySelector('[aria-label=\\'View the files on the floppy\\']').click()");
    await page.waitFor(listed("README.TXT"), 5000, "the floppy's contents view");
    assert.strictEqual(await page.evaluate("document.querySelector('.disklib-atr-add-files-btn').hidden"), false);

    // Loose files go to the folder on screen.
    await page.evaluate(pickFilesExpr(".disklib-atr-add-files-input", [["GAME.PRG", "game"], ["NOTES.TXT", "notes"]]));
    await page.waitFor(listed("GAME.PRG") + " && " + listed("NOTES.TXT"), 10000, "the added files are listed");
    // A folder keeps its name and subfolders.
    await page.evaluate(pickFilesExpr(".disklib-atr-add-folder-input", [["mygame/RUN.PRG", "run"], ["mygame/data/MAP.DAT", "map"]]));
    await page.waitFor(listed("MYGAME"), 10000, "the added folder is listed");
    // Inside DOCS, files go to DOCS.
    await page.evaluate("Array.from(document.querySelectorAll('.disklib-atr-row')).filter(function(r){return r.textContent.indexOf('DOCS')>=0;})[0].querySelector('[aria-label=\\'Open DOCS\\']').click()");
    await page.waitFor(listed("A.TXT") + " && !(" + listed("README.TXT") + ")", 5000, "inside DOCS");
    await page.evaluate(pickFilesExpr(".disklib-atr-add-files-input", [["B.TXT", "b"]]));
    await page.waitFor(listed("B.TXT"), 10000, "B.TXT in DOCS");
    assert.deepStrictEqual(await page.evaluate(floppyPathsExpr("window.__wid")),
      ["DOCS/A.TXT", "DOCS/B.TXT", "GAME.PRG", "MYGAME/DATA/MAP.DAT", "MYGAME/RUN.PRG", "NOTES.TXT", "README.TXT"]);
    await page.evaluate("document.querySelector('.disklib-atr-up-btn').click()");
    await page.waitFor(listed("README.TXT"), 5000, "back in the root");

    // README.TXT exists: declining writes nothing, accepting replaces it.
    const readme = "PCE_ST_LIBRARY.downloadFile(window.__wid).then(function(r){var v=PCE_STImage.openVolume(new Uint8Array(r.buffer));return new TextDecoder().decode(v.read(v.list(0).filter(function(e){return e.name==='README.TXT';})[0]));})";
    const revisions = await page.evaluate("PCE_ST_LIBRARY.listRevisions(window.__wid).length");
    await page.evaluate("window.__asked=[]; window.confirm=function(m){window.__asked.push(m);return false;}; true");
    await page.evaluate(pickFilesExpr(".disklib-atr-add-files-input", [["README.TXT", "v2"], ["MORE.TXT", "more"]]));
    await page.waitFor(status + ".indexOf('Nothing was added')>=0", 10000, "declined");
    assert.strictEqual(await page.evaluate("window.__asked.length"), 1, "one question");
    assert.ok((await page.evaluate("window.__asked[0]")).indexOf("README.TXT") >= 0, "the question names the file");
    assert.strictEqual(await page.evaluate(readme), "v1");
    assert.strictEqual(await page.evaluate("PCE_ST_LIBRARY.listRevisions(window.__wid).length"), revisions, "no revision");
    await page.evaluate("window.confirm=function(m){window.__asked.push(m);return true;}; true");
    await page.evaluate(pickFilesExpr(".disklib-atr-add-files-input", [["README.TXT", "v2"], ["MORE.TXT", "more"]]));
    await page.waitFor(listed("MORE.TXT"), 10000, "accepted");
    assert.strictEqual(await page.evaluate(readme), "v2");
    assert.strictEqual(await page.evaluate("PCE_ST_LIBRARY.listRevisions(window.__wid).length"), revisions + 1);

    // What does not fit is refused with a message, and the floppy does not change.
    await page.evaluate("(function(){var dt=new DataTransfer();dt.items.add(new File([new Uint8Array(800*1024)],'HUGE.BIN'));var i=document.querySelector('.disklib-atr-add-files-input');i.files=dt.files;i.dispatchEvent(new Event('change'));return true;})()");
    await page.waitFor(status + ".indexOf('do not fit')>=0", 10000, "the size error");
    assert.strictEqual(await page.evaluate("PCE_ST_LIBRARY.listRevisions(window.__wid).length"), revisions + 1);
    await page.screenshot("/tmp/pce-st-add-files.png");
    await noPageErrors(page);
  } finally {
    await page.evaluate("PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name.indexOf('" + tag + "')===0;}).forEach(function(f){PCE_ST_LIBRARY.deleteFile(f.id);})");
    await page.close();
  }
});

test("files and folders dragged onto the contents view are added to the folder on screen", async function () {
  // A file and a folder (with a subfolder) on the local disk, dragged as the system would.
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "pce-st-drop-"));
  fs.writeFileSync(path.join(dir, "GAME.PRG"), "game");
  fs.mkdirSync(path.join(dir, "mygame", "data"), { recursive: true });
  fs.writeFileSync(path.join(dir, "mygame", "RUN.PRG"), "run");
  fs.writeFileSync(path.join(dir, "mygame", "data", "MAP.DAT"), "map");
  const page = await openPage();
  const tag = "D" + Date.now().toString(36).toUpperCase().slice(-7);
  await page.evaluate("__click('btnLayoutWork')");
  await page.evaluate("(async function(){var f=await PCE_ST_LIBRARY.addFile('" + tag + ".st', PCE_STImage.createFloppy({files:[{name:'DOCS/A.TXT',data:new Uint8Array([65])}]}));" +
    "window.__did=f.id; var p=await PCE_ST_LIBRARY.addFile('" + tag + ".prg', new Uint8Array([0x60,0x1a,0,0])); return true;})()");
  const row = function (name) {
    return "Array.from(document.querySelectorAll('.disklib-list .disklib-row')).filter(function(r){return r.textContent.indexOf('" + name + "')>=0;})[0]";
  };
  const listed = function (name) { return "document.querySelector('.disklib-atr-list').textContent.indexOf('" + name + "')>=0"; };
  const dropAt = async function (files) {
    const p = await centerOf(page, ".disklib-atr-list");
    await page.drag("dragEnter", p.x, p.y, files);
    await page.drag("dragOver", p.x, p.y, files);
    await page.drag("drop", p.x, p.y, files);
  };
  try {
    // A program takes no files: the drop is refused with a message and the page stays.
    await page.waitFor(row(tag + ".prg"), 5000, "the program is listed");
    await page.evaluate(row(tag + ".prg") + ".querySelector('[aria-label=\\'View the files on the floppy\\']').click()");
    await page.waitFor("!document.querySelector('.disklib-atr-view').hidden", 5000, "the program's contents view");
    await dropAt([path.join(dir, "GAME.PRG")]);
    await page.waitFor("document.querySelector('.disklib-status').textContent.indexOf('only be added to a .st')>=0", 5000, "the refusal");
    assert.strictEqual(await page.evaluate("location.pathname"), "/web/classic.html", "the browser did not open the file");
    await page.evaluate("document.querySelector('.disklib-atr-back-btn').click()");

    await page.evaluate(row(tag + ".st") + ".querySelector('[aria-label=\\'View the files on the floppy\\']').click()");
    await page.waitFor(listed("DOCS"), 5000, "the floppy's contents view");
    await page.evaluate("Array.from(document.querySelectorAll('.disklib-atr-row')).filter(function(r){return r.textContent.indexOf('DOCS')>=0;})[0].querySelector('[aria-label=\\'Open DOCS\\']').click()");
    await page.waitFor(listed("A.TXT"), 5000, "inside DOCS");

    await dropAt([path.join(dir, "GAME.PRG"), path.join(dir, "mygame")]);
    await page.waitFor(listed("GAME.PRG") + " && " + listed("MYGAME"), 10000, "the dropped file and folder are listed");
    assert.deepStrictEqual(await page.evaluate(floppyPathsExpr("window.__did")),
      ["DOCS/A.TXT", "DOCS/GAME.PRG", "DOCS/MYGAME/DATA/MAP.DAT", "DOCS/MYGAME/RUN.PRG"]);
    assert.strictEqual(await page.evaluate("document.querySelector('.disklib-atr-view').classList.contains('drag-over')"), false, "the drop highlight is gone");
    await noPageErrors(page);
  } finally {
    await page.evaluate("PCE_ST_LIBRARY.listFiles().filter(function(f){return f.name.indexOf('" + tag + "')===0;}).forEach(function(f){PCE_ST_LIBRARY.deleteFile(f.id);})");
    await page.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("files added to the floppy in A: survive a later guest write (TOS sees the disk change)", async function () {
  const page = await openPage();
  await reachDesktop(page);
  const tag = "T" + Date.now().toString(36).toUpperCase().slice(-7);
  const img = makeBlankST("GUEST", [{ name: "HELLO.TXT", data: "hello" }]);
  await page.evaluate("(async function(){var f=await PCE_ST_LIBRARY.addFile('" + tag + ".ST', Uint8Array.from(atob('" + img.toString("base64") + "'),function(c){return c.charCodeAt(0);}));" +
    "await PCE_ST_LIBRARY.mountFile(f.id,0); window.__tid=f.id; return true;})()");
  // With the clock stopped between inputs: open A: (TOS reads and caches the directory and
  // the FAT), add NEW.TXT from the library, then create folder X in the A: window (Ctrl+N).
  await page.evaluate("(async function(){var A=PCE_ST_APP;await A.pause();var f=function(n){return A.stepFrames(n);};await f(20);" +
    "for(var i=0;i<6;i++){A.mouse(-50,-28,0);await f(2);} A.mouse(15,6,0); await f(8);" +
    "for(var k=0;k<2;k++){A.mouse(0,0,1);await f(2);A.mouse(0,0,0);await f(3);} await f(200);" +
    "var r=await PCE_ST_LIBRARY.addFilesToFloppy(window.__tid,[{name:'NEW.TXT',data:new Uint8Array(3000).fill(78)}]); window.__slot=r.info.mountedSlot; await f(20);" +
    "var press=async function(c){A.onKeyDown(c);await f(4);A.onKeyUp(c);await f(4);};" +
    "A.onKeyDown('ControlLeft'); await f(3); await press('KeyN'); A.onKeyUp('ControlLeft'); await f(60);" +
    "await press('KeyX'); await press('Enter'); await f(1200); return true;})()");
  try {
    assert.strictEqual(await page.evaluate("window.__slot"), 0, "the floppy is back in A:");
    const report = await page.evaluate("PCE_ST_APP.flushFloppy(0).then(function(f){var r=PCE_STImage.verify(new Uint8Array(f.bytes));return {valid:r.valid,errors:r.errors,files:r.files.map(function(x){return x.path+':'+x.size;}).sort()};})");
    const root = await page.evaluate("PCE_ST_APP.flushFloppy(0).then(function(f){return PCE_STImage.openVolume(new Uint8Array(f.bytes)).list(0).map(function(e){return e.name;}).sort();})");
    if (root.indexOf("X") < 0) await page.screenshot("/tmp/pce-st-add-files-guest.png");
    assert.deepStrictEqual(root, ["HELLO.TXT", "NEW.TXT", "X"], "the guest's folder and the added file are both there");
    assert.deepStrictEqual(report.errors, []);
    assert.deepStrictEqual(report.files, ["HELLO.TXT:5", "NEW.TXT:3000"]);
  } finally {
    await page.evaluate("PCE_ST_APP.start().then(function(){return PCE_ST_LIBRARY.unmountFile(window.__tid);}).then(function(){return PCE_ST_LIBRARY.deleteFile(window.__tid);})");
    await page.close();
  }
});

(async function main() {
  const only = process.argv.find(function (a) { return a.indexOf("--only=") === 0; });
  const filter = only ? only.slice(7) : null;
  if (!fs.existsSync(path.join(OUT, "pce_st_core.wasm"))) {
    console.error("Missing build/out/pce_st_core.wasm: run scripts/build-core.sh");
    process.exit(2);
  }
  const server = await start(0);
  base = "http://127.0.0.1:" + server.address().port;
  chrome = await launch();
  let failed = 0;
  try {
    for (const t of tests) {
      if (filter && t.name.indexOf(filter) < 0) continue;
      const t0 = Date.now();
      try {
        await t.fn();
        console.log("ok   - " + t.name + " (" + (Date.now() - t0) + " ms)");
      } catch (err) {
        failed++;
        console.log("FAIL - " + t.name + "\n       " + (err && err.message ? err.message : err));
      }
    }
  } finally {
    await chrome.close();
    server.close();
  }
  console.log(failed ? failed + " test(s) failed" : "all tests passed");
  process.exit(failed ? 1 : 0);
})();
