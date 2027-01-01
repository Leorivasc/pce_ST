"use strict";
// Tests of web/index.html (the Neon Deck page) in a real (headless) Chrome.
//
// Usage:  node tests/browser/deck.test.js [--only=text]
// Requirements: as tests/browser/browser.test.js (scripts/build-core.sh already run and
// Chrome/Chromium installed, or CHROME=/path/to/browser). It starts its own server.
//
// The deck draws on a p5 canvas, so tests read its state through the page globals:
// PCE_ST_APP (the machine proxy), PCE_STDeckMachine (the bridge), PCE_STDeckPanels (the
// panels), PCE_STDeckHardDisks, PCE_STDeckTelemetry and DeckAppMainLoop (Neon Deck).
// Input goes through real mouse and key events where the behavior is about input.
//
// The deck starts with the EmuTOS ROM of the repository (roms/emutos/), as classic.html does.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { start } = require("../../scripts/serve.js");
const { launch } = require("./cdp.js");
const { makeBlankST } = require("../core/stimage.js");

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

let base = "";
let chrome = null;

const EMUTOS = fs.readFileSync(path.join(__dirname, "..", "..", "roms", "emutos", "etos192us.img"));

function blankImage(label) { return makeBlankST(label || "BLANK", []); }

const PAGE_HELPERS = `
  window.__file = function (name, b64) {
    return new File([Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); })], name);
  };
  // The client point at the center of a panel (p5 canvas coordinates + canvas offset).
  window.__panelCenter = function (key) {
    var p = DeckAppMainLoop.layoutManager.getDrawablePanels().find(function (q) { return q.key === key; });
    var c = document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect();
    return { x: c.left + p.x + p.w / 2, y: c.top + p.y + p.h / 2 };
  };
  window.__canvasPoint = function (x, y) {
    var c = document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect();
    return { x: c.left + x, y: c.top + y };
  };
  window.__launcher = function (label) {
    var b = PCE_STDeckPanels.panels.launchers.find(function (l) { return l.label === label; });
    return __canvasPoint(b.x + b.w / 2, b.y + b.h / 2);
  };
  // DECK TOOLS ("tools") is Neon Deck's own panel; the presets do not hide it.
  window.__visible = function () {
    return DeckAppMainLoop.layoutManager.getDrawablePanels().map(function (p) { return p.key; }).sort().join(',');
  };
  // Records what the deck sends to the machine's keyboard, mouse and joystick.
  window.__spyInput = function () {
    var a = PCE_ST_APP, down = a.onKeyDown, up = a.onKeyUp, mouse = a.mouse, joy = a.joystick, joyMode = a.setJoystickEnabled;
    window.__keys = []; window.__mouse = []; window.__joy = []; window.__joyMode = [];
    a.onKeyDown = function (c) { __keys.push('down:' + c); return down.call(a, c); };
    a.onKeyUp = function (c) { __keys.push('up:' + c); return up.call(a, c); };
    a.mouse = function (dx, dy, b) { __mouse.push([dx, dy, b]); return mouse.call(a, dx, dy, b); };
    a.joystick = function (p) {
      __joy.push(['up', 'down', 'left', 'right', 'fire'].filter(function (k) { return p[k]; }).join('+') || 'center');
      return joy.call(a, p);
    };
    a.setJoystickEnabled = function (on) { __joyMode.push(on); return joyMode.call(a, on); };
    return true;
  };
  window.__feed = [];
  PCE_STDeckMachine.setLogSink(function (e) { __feed.push(e.source + ': ' + e.message); });
  window.__shot = async function () { window.__last = await PCE_ST_APP.captureScreenshot(); return [window.__last.width, window.__last.height]; };
  window.__dark = function (x0, y0, x1, y1) {
    const s = window.__last; let n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (s.rgb[(y * s.width + x) * 3] < 128) n++;
    return n;
  };
  true;
`;

// Pages open with the CRT filter off (headless Chrome renders WebGL in software). Pages a
// test leaves open (because it failed) are closed by the runner.
const openPages = new Set();

async function openDeck(query) {
  const page = await chrome.openPage(base + "/web/index.html" + (query === undefined ? "?crt=0" : query));
  openPages.add(page);
  const close = page.close;
  page.close = function (keepData) { openPages.delete(page); return close(keepData); };
  await page.waitFor("document.readyState === 'complete' && window.PCE_ST_APP && window.PCE_STDeckPanels && DeckAppMainLoop.layoutManager", 20000, "deck loaded");
  await page.waitFor("PCE_ST_APP.ready.then(function () { return true; })", 30000, "worker ready");
  await page.waitFor("window.PCE_ST_LIBRARY && PCE_ST_LIBRARY.isRestored()", 15000, "library restored");
  await page.waitFor("PCE_ST_APP.isRunning()", 30000, "machine running");
  await page.evaluate(PAGE_HELPERS);
  return page;
}

async function openIndex() {
  const page = await chrome.openPage(base + "/web/classic.html?crt=0");
  openPages.add(page);
  const close = page.close;
  page.close = function (keepData) { openPages.delete(page); return close(keepData); };
  await page.waitFor("window.PCE_ST_APP && document.readyState === 'complete'", 20000, "index loaded");
  await page.waitFor("PCE_ST_APP.isRunning()", 45000, "machine running");
  return page;
}

// Drops a file on a panel through the bridge (the resolver maps the point to the panel).
function dropOn(panelKey, name, bytes) {
  return "(function(){var p=__panelCenter('" + panelKey + "');return PCE_STDeckMachine.dropFiles([__file(" + JSON.stringify(name) +
    ",'" + Buffer.from(bytes).toString("base64") + "')],p.x,p.y).then(function(){return true;});})()";
}

async function clickCanvas(page, point) {
  await page.mouse("mouseMoved", point.x, point.y);
  await page.mouse("mousePressed", point.x, point.y, "left");
  await page.mouse("mouseReleased", point.x, point.y, "left");
}

async function noPageErrors(page) {
  const bad = page.console.filter(function (l) { return /EXCEPTION|error:/i.test(l); });
  assert.deepEqual(bad, [], "errors in the console");
}

// The EmuTOS desktop (monochrome, 640x400): text in the menu bar and the dotted background.
const DESKTOP_DRAWN = "(async function(){ await __shot(); var bar = __dark(0,0,640,18), bg = __dark(0,100,640,390);" +
  " return bar > 200 && bar < 4000 && bg > 70000 && bg < 120000; })()";

async function reachDesktop(page) {
  await page.evaluate("PCE_STDeckMachine.setTurbo(true); true");
  try {
    await page.waitFor(DESKTOP_DRAWN, 40000, "EmuTOS desktop");
  } finally {
    await page.evaluate("PCE_STDeckMachine.setTurbo(false); true");
  }
}

// ---- the page ----

test("the deck page loads in English with the WORK preset, EmuTOS running and no errors", async function () {
  const page = await openDeck();
  const ui = await page.evaluate(`({
    title: document.title, lang: document.documentElement.lang,
    visible: __visible(),
    p5: !!document.querySelector('#cnv canvas.p5Canvas'),
    screenInHost: document.querySelector('#deckScreenHost > canvas#screen') !== null,
    pageKey: window.DeckAppConfig.pageKey,
    rom: PCE_STDeckMachine.state.romLabel,
  })`);
  assert.equal(ui.title, "pce_ST Neon Deck");
  assert.equal(ui.lang, "en");
  assert.equal(ui.visible, "feed,library,machine,media,panels,screen,snapshots,tools");
  assert.equal(ui.p5, true);
  assert.equal(ui.screenInHost, true);
  assert.equal(ui.pageKey, "pce_st_deck");
  assert.equal(ui.rom, "EmuTOS");
  await page.sleep(500);
  await noPageErrors(page);
  await page.close();
});

test("the deck is the main view: CLASSIC opens classic.html after a confirmation, and classic.html links back", async function () {
  const page = await openDeck();
  assert.equal(await page.evaluate("location.pathname"), "/web/index.html");
  const point = await page.evaluate("(function(){var p=DeckAppMainLoop.panelWidgets.find(function(e){return e.key==='machine';}).widget;" +
    "var b=p.buttons.find(function(t){return t.label==='CLASSIC';});" +
    "var c=document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect();" +
    "return {x:c.left+b.x+b.w/2,y:c.top+b.y+b.h/2};})()");
  await clickCanvas(page, point);
  await page.waitFor("DeckAppMainLoop.popupManager.isOpen()", 5000, "the confirmation");
  await page.evaluate("DeckAppMainLoop.popupManager.close(true); true");
  await page.waitFor("location.pathname === '/web/classic.html' && document.readyState === 'complete' && !!document.getElementById('linkDeckView')", 20000, "the classic view");
  assert.equal(await page.evaluate("location.search"), "?crt=0", "the URL options go with the page");
  assert.equal(await page.evaluate("document.getElementById('linkDeckView').getAttribute('href')"), "index.html");
  await page.evaluate("document.getElementById('linkDeckView').click(); true");
  await page.waitFor("location.pathname === '/web/index.html' && window.DeckAppMainLoop && DeckAppMainLoop.layoutManager", 20000, "the deck again");
  await page.close();
});

test("the status line shows the state, the video size, the memory and the monitor", async function () {
  const page = await openDeck();
  await page.waitFor("/^RUNNING .* 640X400  1 MB  MONO$/.test(PCE_STDeckMachine.statusText())", 10000, "status line");
  await page.close();
});

test("panel headers are drawn as a solid tab as wide as the label, not as a full-width band", async function () {
  const page = await openDeck();
  // Only DECK TOOLS stays visible, so that no other panel covers its header.
  const result = await page.evaluate(`(function () {
    var m = DeckAppMainLoop;
    var panels = m.layoutManager.getDrawablePanels();
    var styles = panels.map(function (p) { return p.resolveHeaderStyle ? p.resolveHeaderStyle(m.config.panelHeaderStyle) : 'none'; });
    panels.forEach(function (p) { if (p.key !== 'tools') m.setPanelVisibility(p.key, false); });
    return { pageStyle: m.config.panelHeaderStyle || '', styles: Array.from(new Set(styles)) };
  })()`);
  assert.equal(result.pageStyle, "tab");
  assert.deepEqual(result.styles, ["tab"]);
  await page.sleep(300);
  const px = await page.evaluate(`(function () {
    var p = DeckAppMainLoop.layoutManager.getPanel('tools');
    var c = document.querySelector('#cnv canvas.p5Canvas');
    var d = c.width / c.getBoundingClientRect().width;
    var ctx = c.getContext('2d');
    function at(x, y) { return Array.from(ctx.getImageData(Math.round(x * d), Math.round(y * d), 1, 1).data.slice(0, 3)); }
    var f = UI.panelFrame || UI[p.accent] || UI.line;
    return { frame: [f[0], f[1], f[2]], tab: at(p.x + 4, p.y + 16), band: at(p.x + p.w - 8, p.y + 6),
      body: at(p.x + p.w - 8, p.y + 40) };
  })()`);
  function near(a, b) { return a.every(function (v, i) { return Math.abs(v - b[i]) <= 40; }); }
  assert.ok(near(px.tab, px.frame), "the tab is solid in the frame color: " + px.tab + " vs " + px.frame);
  assert.ok(!near(px.band, px.frame), "right of the tab, above the body, there is no header: " + px.band);
  assert.ok(!near(px.body, px.frame), "the body is not in the frame color: " + px.body);
  await noPageErrors(page);
  await page.close();
});

test("the screen sits in the SCREEN panel with a 4:3 picture and follows the panel", async function () {
  const page = await openDeck();
  await page.sleep(300);
  const box = await page.evaluate(`(function () {
    var r = PCE_STDeckPanels.screen.rect;
    var host = document.getElementById('deckScreenHost');
    var c = document.getElementById('screen').getBoundingClientRect();
    return { rect: r, left: parseInt(host.style.left, 10), top: parseInt(host.style.top, 10), w: parseInt(host.style.width, 10),
      h: parseInt(host.style.height, 10), cw: c.width, ch: c.height, display: host.style.display };
  })()`);
  assert.deepEqual([box.left, box.top, box.w, box.h], [box.rect.x, box.rect.y, box.rect.w, box.rect.h]);
  assert.ok(Math.abs(box.cw / box.ch - 4 / 3) < 0.01, "aspect " + (box.cw / box.ch));
  assert.ok(box.cw >= box.rect.w - 1 || box.ch >= box.rect.h - 1, "the picture fills the width or the height");
  assert.equal(box.display, "");
  await page.evaluate("DeckAppMainLoop.setPanelVisibility('screen', false); true");
  await page.waitFor("document.getElementById('deckScreenHost').style.display === 'none'", 3000, "screen hidden");
  await page.evaluate("DeckAppMainLoop.setPanelVisibility('screen', true); true");
  await page.waitFor("document.getElementById('deckScreenHost').style.display === ''", 3000, "screen shown again");
  await page.close();
});

test("a panel moved over the screen is cut out of the screen; a popup hides the screen", async function () {
  const page = await openDeck();
  await page.sleep(300);
  assert.equal(await page.evaluate("document.getElementById('deckScreenHost').style.clipPath"), "", "no cut at first");
  await page.evaluate(`(function () {
    var p = DeckAppMainLoop.layoutManager.getDrawablePanels().find(function (q) { return q.key === 'feed'; });
    var s = PCE_STDeckPanels.screen.rect;
    p.x = s.x + 20; p.y = s.y + 30; DeckAppMainLoop.syncPanelBoundComponents(); return true;
  })()`);
  await page.waitFor("/evenodd/.test(document.getElementById('deckScreenHost').style.clipPath)", 3000, "clip path");
  assert.match(await page.evaluate("document.getElementById('deckScreenHost').style.clipPath"), /M 20 30 H /);
  await page.evaluate("window.__answer = window.NeonDeck.confirm({ title: 'TEST', message: 'Hello' }); true");
  await page.waitFor("document.getElementById('deckScreenHost').style.display === 'none'", 3000, "hidden under the popup");
  await page.evaluate("DeckAppMainLoop.popupManager.close(false); true");
  await page.waitFor("document.getElementById('deckScreenHost').style.display === ''", 3000, "shown after the popup");
  await page.close();
});

// ---- input ----

test("keys typed on the screen reach the ST, not a deck text field; keys the ST lacks are not sent", async function () {
  const page = await openDeck();
  await page.evaluate("__spyInput()");
  await page.evaluate("PCE_STDeckPanels.library.nameInput.focused = true; document.getElementById('screen').focus(); true");
  await page.key("keyDown", "KeyA", "a", 65);
  await page.key("keyUp", "KeyA", "a", 65);
  await page.key("rawKeyDown", "F12", "F12", 123);
  await page.key("keyUp", "F12", "F12", 123);
  await page.sleep(200);
  assert.deepEqual(await page.evaluate("__keys"), ["down:KeyA", "up:KeyA"]);
  assert.equal(await page.evaluate("PCE_STDeckPanels.library.nameInput.getValue()"), "");
  await page.close();
});

test("a click on the screen blurs the deck text fields and gives the screen the focus", async function () {
  const page = await openDeck();
  await page.evaluate("PCE_STDeckPanels.library.nameInput.focused = true; true");
  await clickCanvas(page, await page.evaluate("__panelCenter('screen')"));
  await page.waitFor("document.activeElement === document.getElementById('screen')", 3000, "screen focused");
  assert.equal(await page.evaluate("PCE_STDeckPanels.library.nameInput.focused"), false);
  await page.close();
});

test("leaving the window lets go of the physical keys, not of the keys held on the deck keyboard", async function () {
  const page = await openDeck();
  await page.evaluate("__spyInput(); document.getElementById('screen').focus(); true");
  await page.key("rawKeyDown", "KeyQ", "q", 81);
  await page.evaluate("PCE_STDeckMachine.virtualKey(true, 'KeyW'); window.dispatchEvent(new Event('blur')); true");
  await page.sleep(100);
  assert.deepEqual(await page.evaluate("__keys"), ["down:KeyQ", "down:KeyW", "up:KeyQ"]);
  await page.close();
});

test("the KEYBOARD launcher opens the keyboard on top of the library, which is in the same place", async function () {
  const page = await openDeck();
  await clickCanvas(page, await page.evaluate("__launcher('KEYBOARD')"));
  await page.waitFor("DeckAppMainLoop.isPanelVisible('keyboard')", 3000, "keyboard shown");
  const top = await page.evaluate("(function(){var c=__panelCenter('keyboard');var r=document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect();" +
    "return [DeckAppMainLoop.layoutManager.findTopPanel(c.x-r.left,c.y-r.top).key, PCE_STDeckPanels.resolveDrop(__panelCenter('library').x,__panelCenter('library').y)," +
    "DeckAppMainLoop.panelWidgets[DeckAppMainLoop.panelWidgets.length-1].key];})()");
  assert.deepEqual(top, ["keyboard", null, "keyboard"]);
  await clickCanvas(page, await page.evaluate("__launcher('FLOPPY LIBRARY')"));
  await page.waitFor("!DeckAppMainLoop.isPanelVisible('library')", 3000, "library closed");
  await clickCanvas(page, await page.evaluate("__launcher('FLOPPY LIBRARY')"));
  await page.waitFor("DeckAppMainLoop.isPanelVisible('library')", 3000, "library shown");
  assert.deepEqual(await page.evaluate("PCE_STDeckPanels.resolveDrop(__panelCenter('keyboard').x, __panelCenter('keyboard').y)"), { kind: "library", folderId: "root" });
  await page.close();
});

test("the deck keyboard has the ST's 6 rows; shift holds for one key; caps lock is an ordinary key; hiding it lets go", async function () {
  const page = await openDeck();
  await page.evaluate("__spyInput(); DeckAppMainLoop.setPanelVisibility('library', false); DeckAppMainLoop.setPanelVisibility('keyboard', true); true");
  await page.waitFor("PCE_STDeckPanels.keyboard.rects.length > 0 && PCE_STDeckPanels.keyboard.rects[0].w > 5", 3000, "keyboard laid out");
  const rows = await page.evaluate("new Set(PCE_STDeckPanels.keyboard.rects.map(function (r) { return Math.round(r.y); })).size");
  assert.equal(rows, 6);
  const keyPoint = function (code) {
    return page.evaluate("(function(){var r=PCE_STDeckPanels.keyboard.rects.find(function(k){return k.key.code==='" + code + "';});return __canvasPoint(r.x+r.w/2,r.y+r.h/2);})()");
  };
  await clickCanvas(page, await keyPoint("ShiftLeft"));
  await clickCanvas(page, await keyPoint("KeyA"));
  await clickCanvas(page, await keyPoint("KeyB"));
  assert.deepEqual(await page.evaluate("__keys"), ["down:ShiftLeft", "down:KeyA", "up:KeyA", "up:ShiftLeft", "down:KeyB", "up:KeyB"]);
  await page.evaluate("__keys.length = 0; true");
  await clickCanvas(page, await keyPoint("CapsLock"));
  assert.deepEqual(await page.evaluate("__keys"), ["down:CapsLock", "up:CapsLock"], "caps lock goes down and up like any key");
  // Alternate locked (two quick taps), then the panel is hidden: it lets go.
  const alternate = await keyPoint("AltLeft");
  await clickCanvas(page, alternate);
  await clickCanvas(page, alternate);
  await page.evaluate("__keys.length = 0; DeckAppMainLoop.setPanelVisibility('keyboard', false); true");
  await page.waitFor("__keys.length === 1", 3000, "key released");
  assert.deepEqual(await page.evaluate("__keys"), ["up:AltLeft"]);
  await page.close();
});

test("the function keys F1-F10 sit at the bottom right of the SCREEN panel; a key is held while the button is down", async function () {
  const page = await openDeck();
  await page.evaluate("__spyInput(); true");
  const keys = await page.evaluate("PCE_STDeckPanels.screen.functionKeys.map(function (b) { return { label: b.label, x: b.x, y: b.y, w: b.w, h: b.h }; })");
  assert.deepEqual(keys.map(function (k) { return k.label; }), ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10"]);
  const panel = await page.evaluate("(function(){var p=PCE_STDeckPanels.screen.panel;return {x:p.x,y:p.y,w:p.w,h:p.h};})()");
  const screen = await page.evaluate("PCE_STDeckPanels.screen.rect");
  const last = keys[keys.length - 1];
  // Under the picture, in one row, at the right and clear of the resize corner.
  assert.ok(keys.every(function (k) { return k.y === keys[0].y && k.y >= screen.y + screen.h && k.y + k.h <= panel.y + panel.h; }), "one row under the picture");
  assert.ok(last.x + last.w <= panel.x + panel.w - 20 && last.x + last.w >= panel.x + panel.w - 40, "right-aligned: " + (panel.x + panel.w - last.x - last.w));
  const f5 = keys[4];
  const point = await page.evaluate("__canvasPoint(" + (f5.x + f5.w / 2) + "," + (f5.y + f5.h / 2) + ")");
  await page.mouse("mouseMoved", point.x, point.y);
  await page.mouse("mousePressed", point.x, point.y, "left");
  await page.sleep(100);
  assert.deepEqual(await page.evaluate("__keys"), ["down:F5"], "held while the button is down");
  await page.mouse("mouseReleased", point.x, point.y, "left");
  await page.waitFor("__keys.length === 2", 3000, "key released");
  assert.deepEqual(await page.evaluate("__keys"), ["down:F5", "up:F5"]);
  assert.equal(await page.evaluate("document.activeElement === document.getElementById('screen')"), true, "the screen keeps the keyboard focus");
  await page.close();
});

test("the JOYSTICK panel switches joystick mode on; the stick and FIRE reach port 1; hiding it lets go", async function () {
  const page = await openDeck();
  await page.evaluate("__spyInput(); true");
  await clickCanvas(page, await page.evaluate("__launcher('JOYSTICK')"));
  await page.waitFor("DeckAppMainLoop.isPanelVisible('joystick') && __joyMode.indexOf(true) >= 0", 3000, "joystick mode on");
  assert.equal(await page.evaluate("PCE_ST_APP.getJoystickEnabled()"), true);
  const s = await page.evaluate("(function(){var s=PCE_STDeckPanels.joystick.stick, f=PCE_STDeckPanels.joystick.fire;" +
    "return { c: __canvasPoint(s.x+s.w/2, s.y+s.h/2), half: s.w/2, fire: __canvasPoint(f.x+f.w/2, f.y+f.h/2) };})()");
  // Press at the center (dead zone), drag up and left, let go.
  await page.mouse("mouseMoved", s.c.x, s.c.y);
  await page.mouse("mousePressed", s.c.x, s.c.y, "left");
  await page.mouse("mouseMoved", s.c.x - s.half * 0.8, s.c.y - s.half * 0.8, "left");
  await page.mouse("mouseReleased", s.c.x - s.half * 0.8, s.c.y - s.half * 0.8, "left");
  await clickCanvas(page, s.fire);
  assert.deepEqual(await page.evaluate("__joy"), ["up+left", "center", "fire", "center"]);
  // Hidden with the keyboard joystick off: joystick mode goes off.
  await page.evaluate("__joyMode.length = 0; DeckAppMainLoop.setPanelVisibility('joystick', false); true");
  await page.waitFor("__joyMode.length > 0", 3000, "joystick mode changed");
  assert.deepEqual(await page.evaluate("__joyMode"), [false]);
  assert.equal(await page.evaluate("PCE_ST_APP.getJoystickEnabled()"), false);
  await page.close();
});

test("the keyboard joystick: arrows and Left Ctrl drive port 1, not the ST keyboard; the choice is remembered", async function () {
  let page = await openDeck();
  await page.evaluate("__spyInput(); PCE_STDeckMachine.setKeyJoystick(true); document.getElementById('screen').focus(); true");
  assert.equal(await page.evaluate("localStorage.getItem('pce_st_key_joystick')"), "1");
  assert.equal(await page.evaluate("PCE_ST_APP.getJoystickEnabled()"), true);
  await page.key("rawKeyDown", "ArrowUp", "ArrowUp", 38);
  await page.key("rawKeyDown", "ControlLeft", "Control", 17);
  await page.key("keyUp", "ArrowUp", "ArrowUp", 38);
  await page.key("keyUp", "ControlLeft", "Control", 17);
  await page.sleep(100);
  assert.deepEqual(await page.evaluate("__joy"), ["up", "up+fire", "fire", "center"]);
  assert.deepEqual(await page.evaluate("__keys"), []);
  await page.close(true);
  page = await openDeck();
  assert.equal(await page.evaluate("PCE_STDeckMachine.state.keyJoystick"), true);
  // Off again: the arrows are keys.
  await page.evaluate("__spyInput(); PCE_STDeckMachine.setKeyJoystick(false); document.getElementById('screen').focus(); true");
  await page.key("rawKeyDown", "ArrowUp", "ArrowUp", 38);
  await page.key("keyUp", "ArrowUp", "ArrowUp", 38);
  await page.sleep(100);
  assert.deepEqual(await page.evaluate("__keys"), ["down:ArrowUp", "up:ArrowUp"]);
  await page.close();
});

test("a click on the running screen captures the mouse; the ST gets the movement and both buttons", async function () {
  const page = await openDeck();
  await page.evaluate("__spyInput()");
  const center = await page.evaluate("__panelCenter('screen')");
  await clickCanvas(page, center);
  await page.waitFor("document.pointerLockElement === document.getElementById('screen')", 5000, "pointer captured");
  assert.equal(await page.evaluate("PCE_STDeckMachine.isMouseCaptured()"), true);
  await page.mouse("mouseMoved", center.x + 30, center.y + 10);
  await page.mouse("mousePressed", center.x + 30, center.y + 10, "left");
  await page.mouse("mouseReleased", center.x + 30, center.y + 10, "left");
  await page.mouse("mousePressed", center.x + 30, center.y + 10, "right");
  await page.mouse("mouseReleased", center.x + 30, center.y + 10, "right");
  await page.waitFor("__mouse.some(function (m) { return m[2] === 1; }) && __mouse.some(function (m) { return m[2] === 2; }) && __mouse[__mouse.length - 1][2] === 0", 3000, "both buttons down and up");
  const moves = await page.evaluate("__mouse.filter(function (m) { return m[0] !== 0 || m[1] !== 0; })");
  assert.ok(moves.length > 0, "the movement reached the ST");
  await page.close();
});

// ---- presets, panels and shared settings ----

test("presets: STORAGE shows the hard disks and remote sync; the choice is remembered", async function () {
  let page = await openDeck();
  await page.evaluate("PCE_STDeckPanels.panels.presetSelect.setValue('storage'); true");
  await page.waitFor("__visible() === 'harddisks,library,machine,media,panels,remote,screen,tools'", 3000, "STORAGE panels");
  assert.equal(await page.evaluate("localStorage.getItem('pce_st_deck_layout_preset')"), "storage");
  await page.evaluate("PCE_STDeckPanels.applyLayoutPreset('emulation'); true");
  await page.waitFor("__visible() === 'machine,media,panels,screen,telemetry,tools'", 3000, "EMULATION panels");
  await page.close(true);
  page = await openDeck();
  assert.equal(await page.evaluate("__visible()"), "machine,media,panels,screen,telemetry,tools");
  assert.equal(await page.evaluate("PCE_STDeckPanels.panels.presetSelect.getValue()"), "emulation");
  await page.close();
});

test("a window smaller than the canvas scrolls to every panel; a large window has no scroll bars", async function () {
  const page = await openDeck();
  const sizes = function () {
    return page.evaluate(`(function () {
      var e = document.scrollingElement, c = document.querySelector('#cnv canvas.p5Canvas');
      return { scrollW: e.scrollWidth, scrollH: e.scrollHeight, clientW: e.clientWidth, clientH: e.clientHeight,
        canvasW: c.width / (window.devicePixelRatio || 1), canvasH: c.height / (window.devicePixelRatio || 1) };
    })()`);
  };
  try {
    await page.setViewport(1000, 700);
    await page.waitFor("document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect().height >= PCE_STDeckLogic.MIN_CANVAS.h", 3000, "minimum canvas");
    await page.evaluate("PCE_STDeckPanels.applyLayoutPreset('emulation'); true");
    let s = await sizes();
    assert.ok(s.scrollW >= s.canvasW && s.scrollH >= s.canvasH, "the page can scroll over the whole canvas: " + JSON.stringify(s));
    // Scroll to the bottom right: TELEMETRY, the last panel of the side column, is in view;
    // the screen stays on its panel.
    await page.evaluate("window.scrollTo(1e6, 1e6); true");
    const view = await page.evaluate(`(function () {
      var c = document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect();
      var t = DeckAppMainLoop.layoutManager.getPanel('telemetry'), s = PCE_STDeckPanels.screen.rect;
      var h = document.getElementById('deckScreenHost').getBoundingClientRect();
      return { right: c.left + t.x + t.w, bottom: c.top + t.y + t.h, w: innerWidth, h: innerHeight,
        hostDx: h.left - (c.left + s.x), hostDy: h.top - (c.top + s.y) };
    })()`);
    assert.ok(view.right <= view.w && view.bottom <= view.h, "telemetry in view: " + JSON.stringify(view));
    assert.deepEqual([Math.round(view.hostDx), Math.round(view.hostDy)], [0, 0], "the screen follows the page scroll");
    await page.setViewport(1600, 1000);
    await page.waitFor("document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect().height > PCE_STDeckLogic.MIN_CANVAS.h", 3000, "larger canvas");
    s = await sizes();
    assert.ok(s.scrollW <= s.clientW && s.scrollH <= s.clientH, "no scroll bars: " + JSON.stringify(s));
  } finally {
    await page.close(true);
  }
});

test("the preset follows the window (fullscreen on and off) until the user drags a panel", async function () {
  const page = await openDeck();
  // True when the panel rectangles are the preset's for the window size.
  const isPreset = function (preset, w, h) {
    return "PCE_STDeckLogic.defaultPanels('" + preset + "', " + w + ", " + h + ").every(function (p) {" +
      " var q = DeckAppMainLoop.layoutManager.getPanel(p.key); return q.x === p.x && q.y === p.y && q.w === p.w && q.h === p.h; })";
  };
  const rect = function (key) {
    return page.evaluate("(function () { var p = DeckAppMainLoop.layoutManager.getPanel('" + key + "'); return [p.x, p.y, p.w, p.h]; })()");
  };
  const viewport = async function (w, h) {
    await page.setViewport(w, h);
    await page.waitFor("innerWidth === " + w + " && innerHeight === " + h, 3000, w + "x" + h);
  };
  try {
    // A window, the STORAGE preset; a larger window (as fullscreen), then the window again.
    await viewport(1280, 800);
    await page.evaluate("PCE_STDeckPanels.applyLayoutPreset('storage'); true");
    await page.waitFor(isPreset("storage", 1280, 800), 3000, "STORAGE for 1280x800");
    await viewport(1920, 1080);
    await page.waitFor(isPreset("storage", 1920, 1080), 3000, "STORAGE for 1920x1080");
    await viewport(1280, 800);
    await page.waitFor(isPreset("storage", 1280, 800), 3000, "STORAGE for 1280x800 again");
    assert.equal(await page.evaluate("localStorage.getItem('pce_st_deck_layout_preset')"), "storage");
    // The user drags MACHINE by its header: a new window size keeps the layout.
    const from = await page.evaluate(`(function () {
      NeonDeck.setPanelLayoutEditMode(true);
      var p = DeckAppMainLoop.layoutManager.getPanel('machine'), r = document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect();
      return { x: r.left + p.x + 60, y: r.top + p.y + 10 };
    })()`);
    await page.mouse("mouseMoved", from.x, from.y);
    await page.mouse("mousePressed", from.x, from.y, "left");
    for (let i = 1; i <= 5; i++) {
      await page.mouse("mouseMoved", from.x - 6 * i, from.y + 4 * i, "left");
      await page.sleep(40);
    }
    await page.mouse("mouseReleased", from.x - 30, from.y + 20, "left");
    await page.waitFor("NeonDeck.isLayoutFitted() === false", 3000, "the user layout");
    const machine = await rect("machine");
    const screen = await rect("screen");
    await viewport(1600, 1000);
    await page.sleep(400);
    assert.deepEqual(await rect("machine"), machine, "the dragged panel stays");
    assert.deepEqual(await rect("screen"), screen, "the other panels stay");
    // The preset again: it fits this window and follows it again.
    await page.evaluate("PCE_STDeckPanels.applyLayoutPreset('work'); true");
    await page.waitFor(isPreset("work", 1600, 1000) + " && NeonDeck.isLayoutFitted()", 3000, "WORK for 1600x1000");
  } finally {
    await page.close();
  }
});

// Bug: the deck's library is on the main thread and gives the package as an ArrayBuffer
// (result.buffer); the deck read result.bytes and the download was the text "undefined".
test("EXPORT and WORKSPACE download a ZIP package (.pcest), not the text 'undefined'", async function () {
  const page = await openDeck();
  try {
    for (const w of [{ only: false, name: "library.pcest" }, { only: true, name: "workspace.pcest" }]) {
      const file = await page.evaluate(`(async function () {
        var files = [], create = URL.createObjectURL, click = HTMLAnchorElement.prototype.click;
        URL.createObjectURL = function (blob) { files.push({ blob: blob }); return create.call(URL, blob); };
        HTMLAnchorElement.prototype.click = function () { if (files.length) files[files.length - 1].name = this.download; };
        try { await PCE_STDeckMachine.exportLibrary(${w.only}); } finally { URL.createObjectURL = create; HTMLAnchorElement.prototype.click = click; }
        if (files.length !== 1) return { count: files.length };
        var head = Array.from(new Uint8Array(await files[0].blob.slice(0, 4).arrayBuffer()));
        return { count: 1, name: files[0].name, size: files[0].blob.size, head: head };
      })()`);
      assert.equal(file.count, 1, w.name + ": one download");
      assert.equal(file.name, w.name);
      assert.deepEqual(file.head, [0x50, 0x4b, 0x03, 0x04], w.name + ": a ZIP package, got " + JSON.stringify(file));
      assert.ok(file.size >= 22, w.name + ": size " + file.size);
    }
  } finally {
    await page.close();
  }
});

test("RENAME renames the selected floppy (it stays in its drive); classic.html renames with the pen of its row", async function () {
  const page = await openDeck();
  const named = function (name) { return "PCE_ST_LIBRARY.listFiles('root').find(function (f) { return f.name === " + JSON.stringify(name) + "; })"; };
  // Selects the floppy in FLOPPY LIBRARY, types the name and clicks RENAME on the canvas.
  const renameOnDeck = async function (diskName, newName) {
    const point = await page.evaluate(`(function () {
      var p = DeckAppMainLoop.panelWidgets.find(function (e) { return e.key === 'library'; }).widget;
      var f = ${named(diskName)};
      p.folderId = 'root';
      p.list.selectedKey = 'file:' + f.id;
      p.nameInput.setValue(${JSON.stringify(newName)});
      var b = p.fileTools.find(function (t) { return t.label === 'RENAME'; });
      var c = document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect();
      return { x: c.left + b.x + b.w / 2, y: c.top + b.y + b.h / 2 };
    })()`);
    await clickCanvas(page, point);
  };
  try {
    await page.setViewport(1600, 1000);
    await page.evaluate("PCE_STDeckMachine.createBlankFloppy('RenameMe', 'root').then(function () { return PCE_STDeckMachine.createBlankFloppy('Taken', 'root'); }).then(function () { return true; })");
    await page.waitFor(named("RenameMe.st") + " && " + named("Taken.st"), 5000, "two floppies");
    await page.evaluate("PCE_STDeckMachine.mountLibraryFile(" + named("RenameMe.st") + ", 1).then(function () { return true; })");
    await page.waitFor(named("RenameMe.st") + ".mountedSlot === 1", 5000, "in the drive");
    // A name without the extension gets it; the floppy stays in its drive.
    await renameOnDeck("RenameMe.st", "Renamed");
    await page.waitFor(named("Renamed.st"), 5000, "the new name");
    assert.equal(await page.evaluate(named("Renamed.st") + ".mountedSlot"), 1, "still in its drive");
    // The name of the other floppy (other case) is refused.
    await renameOnDeck("Renamed.st", "taken.st");
    await page.sleep(400);
    assert.ok(await page.evaluate("!!" + named("Renamed.st")), "a taken name is refused");
    // classic.html: the pen of the row (the prompt answers "Classic").
    // The same URL options (a page of its own libraries in the tests).
    await page.evaluate("location.href = 'classic.html' + location.search; true");
    await page.waitFor("location.pathname.endsWith('/classic.html') && !!document.querySelector('button.disklib-rename-btn[title=\"Rename Taken.st\"]')", 30000, "the classic view with the library");
    await page.evaluate("window.prompt = function () { return 'Classic'; }; document.querySelector('button.disklib-rename-btn[title=\"Rename Taken.st\"]').click(); true");
    await page.waitFor("!!document.querySelector('button.disklib-rename-btn[title=\"Rename Classic.st\"]')", 5000, "the classic row with the new name");
  } finally {
    await page.close();
  }
});

test("in a small scrolled window a popup opens in view, and the page does not scroll", async function () {
  const page = await openDeck();
  try {
    // Arrange: the canvas is larger than the window; scroll to the bottom right.
    await page.setViewport(600, 400);
    await page.waitFor("document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect().height >= PCE_STDeckLogic.MIN_CANVAS.h", 3000, "minimum canvas");
    // The scroll bars come after the resize; scroll again when the page is settled.
    await page.evaluate("window.scrollTo(1e6, 1e6); true");
    await page.sleep(500);
    await page.evaluate("window.scrollTo(1e6, 1e6); true");
    await page.sleep(200);
    const before = await page.evaluate("[Math.round(scrollX), Math.round(scrollY)]");
    assert.ok(before[0] > 0 && before[1] > 0, "the page is scrolled: " + before);
    // Act: open an alert.
    await page.evaluate("window.NeonDeck.alert({ title: 'TEST', message: 'Hello' }); true");
    await page.sleep(300);
    const r = await page.evaluate(`(function () {
      var c = document.querySelector('#cnv canvas.p5Canvas').getBoundingClientRect();
      var k = c.width / width, b = DeckAppMainLoop.popupManager.getPopupBounds();
      return { open: DeckAppMainLoop.popupManager.isOpen(), scroll: [Math.round(scrollX), Math.round(scrollY)],
        left: c.left + b.x * k, top: c.top + b.y * k, right: c.left + (b.x + b.w) * k, bottom: c.top + (b.y + b.h) * k,
        w: innerWidth, h: innerHeight };
    })()`);
    await page.evaluate("DeckAppMainLoop.popupManager.close(true); true");
    // Assert: the box is inside the window and the scroll position is the same.
    assert.equal(r.open, true);
    assert.deepEqual(r.scroll, before, "the page did not scroll");
    assert.ok(r.left >= 0 && r.top >= 0 && r.right <= r.w && r.bottom <= r.h, "the popup is in view: " + JSON.stringify(r));
    await noPageErrors(page);
  } finally {
    await page.close(true);
  }
});

test("settings made on the deck (memory and monitor) apply on classic.html", async function () {
  let page = await openDeck();
  await page.evaluate("PCE_STDeckMachine.setRamKB(2048); true");
  await page.evaluate("PCE_STDeckMachine.setMonitor(false); true");
  assert.deepEqual(await page.evaluate("[localStorage.getItem('pce_st_ram_kb'), localStorage.getItem('pce_st_monitor')]"), ["2048", "color"]);
  await page.waitFor("/  2 MB  COLOR$/.test(PCE_STDeckMachine.statusText())", 15000, "restarted with the new hardware");
  await page.close(true);
  page = await openIndex();
  assert.deepEqual(await page.evaluate("[document.getElementById('ramSelect').value, document.getElementById('monitorSelect').value]"), ["2048", "color"]);
  await page.close();
});

// ---- media ----

test("drops: a 192K ROM on the screen restarts the ST with it; a floppy on the screen goes into A:, on the library into its folder", async function () {
  const page = await openDeck();
  await page.evaluate(dropOn("screen", "My TOS.img", EMUTOS));
  await page.waitFor("PCE_STDeckMachine.state.romChoice === 'My TOS'", 15000, "ROM chosen");
  await page.waitFor("PCE_ST_APP.isRunning()", 15000, "running again");
  assert.ok(await page.evaluate("PCE_STDeckMachine.state.romNames.indexOf('My TOS') >= 0"), "the ROM is in the ROM library");
  await page.evaluate(dropOn("screen", "Games.st", blankImage("GAMES")));
  await page.waitFor("PCE_ST_APP.getFloppyInfo(0) && PCE_ST_APP.getFloppyInfo(0).name === 'Games.st'", 10000, "in A:");
  await page.evaluate(dropOn("library", "Work.st", blankImage("WORK")));
  await page.waitFor("PCE_ST_LIBRARY.listAllFiles().length === 2", 5000, "two library entries");
  const files = await page.evaluate("PCE_ST_LIBRARY.listFiles().map(function (f) { return f.name + ':' + f.mountedSlot; }).sort()");
  assert.deepEqual(files, ["Games.st:0", "Work.st:-1"]);
  await page.evaluate(dropOn("machine", "Other.st", blankImage("OTHER")));
  await page.sleep(300);
  assert.equal(await page.evaluate("PCE_ST_LIBRARY.listAllFiles().length"), 2);
  assert.equal(await page.evaluate("PCE_STDeckPanels.resolveDrop(__panelCenter('machine').x, __panelCenter('machine').y)"), null);
  await noPageErrors(page);
  await page.close();
});

test("drops: a file dragged from the desktop onto the library panel is added to the library", async function () {
  const page = await openDeck();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pce-st-deck-"));
  const file = path.join(dir, "Dragged.st");
  fs.writeFileSync(file, blankImage("DRAGGED"));
  try {
    const p = await page.evaluate("__panelCenter('library')");
    await page.drag("dragEnter", p.x, p.y, [file]);
    await page.drag("dragOver", p.x, p.y, [file]);
    await page.drag("drop", p.x, p.y, [file]);
    await page.waitFor("PCE_ST_LIBRARY.listAllFiles().map(function (f) { return f.name; }).join() === 'Dragged.st'", 10000, "added");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await page.close();
  }
});

test("floppy library: NEW FLOPPY, a folder, the trash; a floppy in a drive can be taken out from the page", async function () {
  const page = await openDeck();
  await page.evaluate("PCE_STDeckMachine.createBlankFloppy('Games', 'root').then(function () { return true; })");
  await page.waitFor("PCE_ST_LIBRARY.listFiles('root').some(function (f) { return f.name === 'Games.st'; })", 5000, "blank floppy");
  await page.evaluate("PCE_STDeckMachine.createLibraryFolder('Disks', 'root').then(function () { return true; })");
  const folder = await page.evaluate("PCE_ST_LIBRARY.listFolders('root')[0].id");
  await page.evaluate("PCE_STDeckMachine.moveLibraryFile(PCE_ST_LIBRARY.listFiles('root')[0], '" + folder + "').then(function () { return true; })");
  assert.deepEqual(await page.evaluate("PCE_STDeckMachine.listLibraryFiles('" + folder + "').map(function (f) { return f.name; })"), ["Games.st"]);
  // In B:, then out again: the ST has no eject lock.
  await page.evaluate("PCE_STDeckMachine.mountLibraryFile(PCE_ST_LIBRARY.listAllFiles()[0], 1).then(function () { return true; })");
  await page.waitFor("PCE_ST_APP.getFloppyInfo(1) && PCE_ST_APP.getFloppyInfo(1).name === 'Games.st'", 5000, "in B:");
  await page.evaluate("PCE_STDeckMachine.unmountLibraryFile(PCE_ST_LIBRARY.listAllFiles()[0]).then(function () { return true; })");
  await page.waitFor("!PCE_ST_APP.getFloppyInfo(1)", 5000, "taken out");
  await page.evaluate("PCE_STDeckMachine.createBlankFloppy('Spare', 'root').then(function () { return PCE_STDeckMachine.deleteLibraryFile(PCE_ST_LIBRARY.listFiles('root')[0]); }).then(function () { return true; })");
  assert.deepEqual(await page.evaluate("PCE_STDeckMachine.listLibraryTrash().map(function (f) { return f.name; })"), ["Spare.st"]);
  await page.evaluate("PCE_STDeckMachine.restoreLibraryTrash(PCE_STDeckMachine.listLibraryTrash()[0]).then(function () { return true; })");
  assert.deepEqual(await page.evaluate("PCE_STDeckMachine.listLibraryFiles('root').map(function (f) { return f.name; })"), ["Spare.st"]);
  await page.close();
});

test("snapshots: the deck's quick slot is the one classic.html shows; a restore brings the machine back", async function () {
  let page = await openDeck();
  await page.evaluate("PCE_STDeckMachine.quickSave().then(function () { return true; })");
  const slot = await page.evaluate("PCE_STDeckMachine.state.quickSnapshot && PCE_STDeckMachine.state.quickSnapshot.meta");
  assert.equal(slot.romLabel, "EmuTOS");
  assert.deepEqual([slot.config.ramKB, slot.config.mono], [1024, true]);
  await page.evaluate("PCE_STDeckMachine.quickLoad().then(function () { return true; })");
  assert.ok(await page.evaluate("__feed.indexOf('SNAPSHOT: Snapshot restored') >= 0"), "restored");
  await page.waitFor("PCE_ST_APP.isRunning()", 5000, "running after the restore");
  await page.close(true);
  page = await openIndex();
  await page.evaluate("document.getElementById('btnSnapshots').click(); true");
  await page.waitFor("document.querySelector('.snapshot-slot-state').textContent === 'Saved'", 5000, "the slot on classic.html");
  assert.match(await page.evaluate("document.querySelector('.snapshot-slot-meta').textContent"), /ROM EmuTOS {2}\| {2}mono, 1024K/);
  await page.close();
});

test("the SNAPSHOTS panel at its minimum height shows its buttons and every text line, with no overlap", async function () {
  const page = await openDeck();
  await page.evaluate("PCE_STDeckMachine.quickSave().then(function () { return true; })");
  // The panel at its minimum size (the size of a short window) and a busy label shown.
  await page.evaluate(`(function () {
    var p = DeckAppMainLoop.layoutManager.getDrawablePanels().find(function (q) { return q.key === 'snapshots'; });
    p.w = p.minSize.w; p.h = p.minSize.h; PCE_STDeckMachine.state.snapshotBusy = 'SAVING';
    DeckAppMainLoop.syncPanelBoundComponents(); return true;
  })()`);
  await page.sleep(200);
  const box = await page.evaluate(`(function () {
    var s = PCE_STDeckPanels.snapshots, p = s.panel;
    textSize(10);
    var lines = s.textLines();
    return { panel: { x: p.x, y: p.y, w: p.w, h: p.h }, body: { x: s.x, w: s.w }, textY: s.textY, lineH: s.LINE_H, lines: lines,
      widths: lines.map(function (l) { return textWidth(l); }),
      buttons: s.tools.map(function (b) { return { label: b.label, x: b.x, y: b.y, w: b.w, h: b.h }; }) };
  })()`);
  await page.evaluate("PCE_STDeckMachine.state.snapshotBusy = ''; true");
  assert.equal(box.lines.length, 4, "busy, then the date, the ROM and the machine of the slot: " + JSON.stringify(box.lines));
  assert.equal(box.lines[0], "SAVING...");
  assert.equal(box.lines[2], "ROM EmuTOS");
  assert.match(box.lines[3], /^mono 1 MB, /);
  const bottom = box.panel.y + box.panel.h - 4;
  for (const b of box.buttons) {
    assert.ok(b.x >= box.panel.x && b.x + b.w <= box.panel.x + box.panel.w, b.label + " inside the panel width");
    assert.ok(b.y + b.h <= box.textY, b.label + " above the text");
  }
  assert.ok(box.textY + box.lines.length * box.lineH <= bottom, "the text ends at " + (box.textY + box.lines.length * box.lineH) + ", the panel at " + bottom);
  box.widths.forEach(function (w, i) { assert.ok(w <= box.body.w, "line not cut: " + box.lines[i] + " (" + Math.round(w) + " > " + box.body.w + ")"); });
  await page.close();
});

test("hard disks: CREATE adds a blank disk; D: waits for C:; C: on a running ST waits for the restart the deck offers", async function () {
  const page = await openDeck();
  await page.evaluate("PCE_STDeckMachine.setConfirm(function (title, message) { window.__asked = title + ': ' + message; return Promise.resolve(true); }); true");
  await page.evaluate("PCE_STDeckHardDisks.create('Work.img', 8).then(function () { return true; })");
  await page.waitFor("PCE_STDeckHardDisks.getView().disks.length === 1", 5000, "disk listed");
  const disk = await page.evaluate("PCE_STDeckHardDisks.getView().disks[0]");
  assert.deepEqual([disk.name, disk.size, disk.unit], ["Work.img", 8 * 1024 * 1024, -1]);
  // D: alone is refused.
  await page.evaluate("PCE_STDeckHardDisks.mount(1, '" + disk.id + "').then(function () { return true; })");
  assert.match(await page.evaluate("PCE_STDeckHardDisks.getView().status"), /^Mount a disk in C: first/);
  assert.deepEqual(await page.evaluate("PCE_ST_HD_LIBRARY.getMounts()"), [null, null]);
  await page.evaluate("PCE_STDeckHardDisks.mount(0, '" + disk.id + "').then(function () { return true; })");
  assert.match(await page.evaluate("window.__asked"), /^RESTART: Work\.img will be in C: when the machine restarts\./);
  await page.waitFor("PCE_STDeckHardDisks.getView().units[0].name === 'Work.img'", 10000, "in C: after the restart");
  assert.deepEqual(await page.evaluate("PCE_ST_HD_LIBRARY.getMounts()"), [disk.id, null]);
  assert.equal(await page.evaluate("PCE_STDeckHardDisks.getView().disks[0].unit"), 0);
  await page.close();
});

// ---- telemetry ----

test("telemetry at the EmuTOS desktop reads the TOS system variables and the TOS header", async function () {
  const page = await openDeck();
  await reachDesktop(page);
  await page.evaluate("DeckAppMainLoop.setPanelVisibility('telemetry', true); true");
  // Two samples, 250 ms apart at least, give the rates.
  await page.waitFor("(function(){var d=PCE_STDeckTelemetry.sample();return d.online && d.mem && d.mem.valid && d.os && d.history.length >= 3;})()", 10000, "telemetry");
  const t = await page.evaluate("(function(){var d=PCE_STDeckTelemetry.sample();return { mem: d.mem, os: d.os, mhz: d.mhz, fps: d.fps, tickHz: d.tickHz," +
    " lines: PCE_STDeckPanels.telemetry.systemLines(d) };})()");
  assert.equal(t.mem.phystop, 1024 * 1024);
  assert.equal(t.mem.resolution, "HIGH");
  assert.match(t.mem.drives, /^AB/);
  assert.ok(t.mem.membot < t.mem.memtop && t.mem.vBasAd >= t.mem.memtop, "TPA below the screen");
  assert.match(t.os.version, /^\d+\.\d\d$/);
  assert.ok(t.mhz > 1, "the CPU clock moves: " + t.mhz);
  assert.ok(t.fps > 10 && t.tickHz > 50, "frames " + t.fps + ", timer " + t.tickHz);
  assert.equal(t.lines.length, 3);
  assert.match(t.lines[0], /^PHYSTOP \$00100000 {2}MEMBOT \$/);
  assert.match(t.lines[1], / HIGH {2}DRIVES AB/);
  assert.match(t.lines[2], new RegExp("^TOS " + t.os.version.replace(".", "\\.")));
  await noPageErrors(page);
  await page.close();
});

(async function main() {
  const only = process.argv.find(function (a) { return a.indexOf("--only=") === 0; });
  const filter = only ? only.slice(7) : null;
  const server = await start(0);
  base = "http://127.0.0.1:" + server.address().port;
  chrome = await launch({ width: 1200, height: 900 });
  let failed = 0, passed = 0;
  try {
    for (const t of tests) {
      if (filter && t.name.indexOf(filter) < 0) continue;
      const t0 = Date.now();
      try {
        await t.fn();
        passed++;
        console.log("ok   - " + t.name + " (" + (Date.now() - t0) + " ms)");
      } catch (err) {
        failed++;
        console.log("FAIL - " + t.name + "\n       " + (err && err.message ? err.message : err));
      }
      for (const page of Array.from(openPages)) await page.close().catch(function () { /* already gone */ });
    }
  } finally {
    await chrome.close();
    server.close();
  }
  console.log(passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
})();
