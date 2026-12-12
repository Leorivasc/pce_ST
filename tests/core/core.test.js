"use strict";
// Core tests (build/out/pce_st_core.js) in Node.
//
// Usage:  node tests/core/core.test.js
//   Uses the EmuTOS in roms/emutos/. For another ROM: pass its path as an
//   argument or set PCE_ST_ROM=/path/to/other.img
// Prerequisite: scripts/build-core.sh
//
// Each test creates its own module instance (independent memory), with the
// time fixed so that runs are reproducible.

const assert = require("assert");
const path = require("path");
const { createCore, writePng } = require("./harness.js");
const { makeBlankST, listRoot } = require("./stimage.js");
const { stFromToStx, trackImage } = require("./stximage.js");

const OUT = path.join(__dirname, "..", "..", "build", "out");
const BOOT_FRAMES = 1600; // EmuTOS reaches the desktop around frame ~1300 (mono)
const ST_CPU_CLOCK = 8000000;

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

function darkPixels(video, x0, y0, x1, y1) {
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) if (video.rgb[(y * video.width + x) * 3] < 128) n++;
  }
  return n;
}

function diffPixels(a, b, x0, y0, x1, y1) {
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * a.width + x) * 3;
      if (a.rgb[i] !== b.rgb[i]) n++;
    }
  }
  return n;
}

async function bootDesktop(opts) {
  const core = await createCore(opts);
  for (let i = 0; i < BOOT_FRAMES; i++) { core.stepFrame(); core.takeAudio(); }
  return core;
}

test("boots EmuTOS to the desktop (640x400 mono)", async function () {
  const core = await bootDesktop();
  const v = core.video();
  assert.strictEqual(v.width, 640);
  assert.strictEqual(v.height, 400);
  // Menu bar on top and a dotted background: lots of dark pixels, and the
  // first rows of the menu already contain text.
  assert.ok(darkPixels(v, 0, 0, 640, 400) > 100000, "desktop background");
  assert.ok(darkPixels(v, 0, 0, 640, 18) > 200, "menu bar");
  writePng(path.join(OUT, "desktop.png"), v.width, v.height, v.rgb);
});

test("is deterministic: two instances give the same state digest", async function () {
  const a = await createCore();
  const b = await createCore();
  a.stepFrames(300);
  b.stepFrames(300);
  assert.strictEqual(a.hash(), b.hash());
  a.mouse(10, 5, 0); b.mouse(10, 5, 0);
  a.stepFrames(20); b.stepFrames(20);
  assert.strictEqual(a.hash(), b.hash());
  const c = await createCore({ time: 1800000000 });
  c.stepFrames(320);
  assert.notStrictEqual(a.hash(), c.hash(), "a different time must change the state");
});

test("stepping by cycles is equivalent to stepping by frames", async function () {
  const a = await createCore();
  const b = await createCore();
  a.stepFrames(250);
  const cycles = a.clock();
  assert.strictEqual(cycles % 16, 0);
  b.stepCycles(cycles);
  assert.strictEqual(b.clock(), cycles);
  assert.strictEqual(b.hash(), a.hash());
});

test("audio follows emulated time", async function () {
  const core = await createCore();
  let total = 0;
  for (let i = 0; i < 400; i++) { core.stepFrame(); total += core.takeAudio().length; }
  const expected = Math.floor(core.clock() * 48000 / ST_CPU_CLOCK);
  assert.ok(Math.abs(total - expected) <= 1, "samples " + total + " expected " + expected);
  assert.strictEqual(core.audioDropped(), 0);
});

test("idle audio is exact silence (no DC offset)", async function () {
  const core = await createCore();
  for (let i = 0; i < 300; i++) {
    core.stepFrame();
    const a = core.takeAudio();
    for (let j = 0; j < a.length; j++) assert.strictEqual(a[j], 0, "non-zero sample in frame " + i);
  }
});

test("the PSG produces a tone at the programmed frequency", async function () {
  const core = await createCore();
  core.stepFrames(10);
  core.takeAudio();
  function psg(reg, val) { core.poke8(0xff8800, reg); core.poke8(0xff8802, val); }
  const period = 448; // f = 2 MHz / (16 * 448) = 279.0 Hz
  psg(0, period & 0xff); psg(1, period >> 8);
  psg(7, 0x3e);         // tone A only
  psg(8, 0x0f);         // maximum volume
  const samples = [];
  for (let i = 0; i < 36; i++) { // ~0.5 s in mono
    core.stepFrame();
    samples.push(core.takeAudio());
  }
  const all = Int16Array.from(samples.reduce(function (acc, s) { return acc.concat(Array.from(s)); }, []));
  let peak = 0;
  for (let i = 0; i < all.length; i++) peak = Math.max(peak, Math.abs(all[i]));
  assert.ok(peak > 1000 && peak < 20000, "there is signal and it does not clip (peak " + peak + ")");
  // Zero crossings relative to the mean.
  let mean = 0; for (let i = 0; i < all.length; i++) mean += all[i]; mean /= all.length;
  assert.ok(Math.abs(mean) < 500, "signal centered on zero (mean " + mean.toFixed(0) + ")");
  let crossings = 0;
  for (let i = 1; i < all.length; i++) if ((all[i - 1] - mean) * (all[i] - mean) < 0) crossings++;
  const seconds = all.length / 48000;
  const freq = crossings / 2 / seconds;
  assert.ok(Math.abs(freq - 279) < 279 * 0.05, "measured frequency " + freq.toFixed(1) + " Hz");
});

test("the mouse moves the cursor and a click selects an icon", async function () {
  const core = await bootDesktop();
  const before = core.video();
  // Trash icon area (bottom left).
  const REGION = [10, 350, 70, 395];
  // The cursor starts near the center; move it to the trash in steps.
  for (let i = 0; i < 6; i++) { core.mouse(-50, 30, 0); core.stepFrames(2); }
  core.mouse(12, -14, 0); core.stepFrames(4); // on top of the icon
  core.stepFrames(5);
  const moved = core.video();
  assert.ok(diffPixels(before, moved, 0, 0, 640, 400) > 20, "the cursor moved");
  core.mouse(0, 0, 1); core.stepFrames(4);   // press
  core.mouse(0, 0, 0); core.stepFrames(30);  // release (GEM selects on release)
  const clicked = core.video();
  assert.ok(diffPixels(moved, clicked, REGION[0], REGION[1], REGION[2], REGION[3]) > 500,
    "the trash icon changes when it is selected");
  writePng(path.join(OUT, "click.png"), clicked.width, clicked.height, clicked.rgb);
});

test("the keyboard reaches TOS (the A key leaves its code in RAM)", async function () {
  const core = await bootDesktop();
  const RAM = 0x20000;
  function snapshot() { const a = new Uint8Array(RAM); for (let i = 0; i < RAM; i++) a[i] = core.peek8(i); return a; }
  const before = snapshot();
  const A = core.keyCode("a");
  assert.ok(A > 0, "pce_key_from_string('a')");
  core.key(1, A); core.stepFrames(6);
  core.key(2, A); core.stepFrames(6);
  const after = snapshot();
  let found = false;
  for (let i = 0; i < RAM; i++) if (before[i] !== after[i] && after[i] === 0x1e) { found = true; break; }
  assert.ok(found, "scancode 0x1E appears in RAM after pressing A");
});

// Moves the cursor to the drive A: icon (top left) and double-clicks.
// The ST cursor starts at the center of the screen (320, 200).
function openDriveA(core) {
  for (let i = 0; i < 6; i++) { core.mouse(-50, -28, 0); core.stepFrames(2); }
  core.mouse(15, 6, 0); core.stepFrames(8);
  for (let k = 0; k < 2; k++) { core.mouse(0, 0, 1); core.stepFrames(2); core.mouse(0, 0, 0); core.stepFrames(3); }
  core.stepFrames(200);
}

function typeKey(core, name) {
  const k = core.keyCode(name);
  core.key(1, k); core.stepFrames(4);
  core.key(2, k); core.stepFrames(4);
}

const WINDOW = [20, 100, 320, 290]; // the A: window

test("mounts a .st floppy and TOS reads its directory", async function () {
  const withFiles = await bootDesktop();
  const img1 = makeBlankST("TESTDISK", [
    { name: "HELLO.TXT", data: "hello atari st\r\n" },
    { name: "DATA.BIN", data: Buffer.alloc(3000, 7) },
  ]);
  assert.strictEqual(withFiles.mountFloppy(0, img1), 0);
  withFiles.stepFrames(20);
  const before = withFiles.video();
  openDriveA(withFiles);
  const win1 = withFiles.video();
  assert.ok(diffPixels(before, win1, WINDOW[0], WINDOW[1], WINDOW[2], WINDOW[3]) > 3000, "the A: window opens");
  writePng(path.join(OUT, "floppy.png"), win1.width, win1.height, win1.rgb);

  // With other files, the window contents change.
  const other = await bootDesktop();
  other.mountFloppy(0, makeBlankST("OTHER", [{ name: "ONLY.TXT", data: "x" }]));
  other.stepFrames(20);
  openDriveA(other);
  const win2 = other.video();
  assert.ok(diffPixels(win1, win2, WINDOW[0], WINDOW[1], WINDOW[2], WINDOW[3]) > 200, "the listing depends on the image");
});

test("guest writes reach the image when the floppy is flushed", async function () {
  const core = await bootDesktop();
  const img = makeBlankST("TESTDISK", [{ name: "HELLO.TXT", data: "hello atari st\r\n" }]);
  core.mountFloppy(0, img);
  core.stepFrames(20);
  openDriveA(core);
  assert.strictEqual(core.diskModified(0), false);
  // Ctrl+N creates a folder in the active window; it is named X.
  const ctrl = core.keyCode("Ctrl");
  core.key(1, ctrl); core.stepFrames(3); typeKey(core, "n"); core.key(2, ctrl); core.stepFrames(60);
  typeKey(core, "x"); typeKey(core, "Return");
  core.stepFrames(1200); // the emulated floppy is slow
  assert.strictEqual(core.diskModified(0), true, "the guest wrote to the floppy");
  assert.deepStrictEqual(listRoot(core.readFloppy(0)).map(function (e) { return e.name; }), ["HELLO.TXT"],
    "before flushing, the file does not change");
  assert.strictEqual(core.diskFlush(0), 0);
  assert.strictEqual(core.diskModified(0), false);
  const root = listRoot(core.readFloppy(0));
  assert.deepStrictEqual(root.map(function (e) { return e.name; }).sort(), ["HELLO.TXT", "X"]);
  assert.strictEqual(root.find(function (e) { return e.name === "X"; }).attr & 0x10, 0x10, "X is a directory");
});

test("mounting another image over a modified floppy does not mix the contents", async function () {
  const core = await bootDesktop();
  core.mountFloppy(0, makeBlankST("ONE", [{ name: "HELLO.TXT", data: "hello" }]));
  core.stepFrames(20);
  openDriveA(core);
  const ctrl = core.keyCode("Ctrl");
  core.key(1, ctrl); core.stepFrames(3); typeKey(core, "n"); core.key(2, ctrl); core.stepFrames(60);
  typeKey(core, "x"); typeKey(core, "Return");
  core.stepFrames(1200);
  assert.strictEqual(core.diskModified(0), true, "the guest modified the first floppy");

  const two = makeBlankST("TWO", [{ name: "OTHER.TXT", data: "different" }]);
  assert.strictEqual(core.mountFloppy(0, two), 0);
  core.stepFrames(20);
  assert.strictEqual(core.diskFlush(0), 0);
  assert.ok(core.readFloppy(0).equals(two), "after mounting the second image, the floppy is exactly that image");
});

test("a .stx (Pasti) floppy shows the same files as the same image mounted as .st", async function () {
  const st = makeBlankST("TESTDISK", [{ name: "HELLO.TXT", data: "hello atari st\r\n" }, { name: "DATA.BIN", data: Buffer.alloc(3000, 7) }]);
  const asSt = await bootDesktop();
  assert.strictEqual(asSt.mountFloppy(0, st), 0);
  asSt.stepFrames(20);
  openDriveA(asSt);
  const asStx = await bootDesktop();
  assert.strictEqual(asStx.mountFloppy(0, stFromToStx(st), "stx"), 0);
  asStx.stepFrames(20);
  openDriveA(asStx);
  const a = asSt.video(), b = asStx.video();
  assert.strictEqual(diffPixels(a, b, WINDOW[0], WINDOW[1], WINDOW[2], WINDOW[3]), 0, "the A: window is identical");
  // Control: a different image does change the window, so the comparison can fail.
  const other = await bootDesktop();
  other.mountFloppy(0, stFromToStx(makeBlankST("OTHER", [{ name: "ONLY.TXT", data: "x" }])), "stx");
  other.stepFrames(20);
  openDriveA(other);
  assert.ok(diffPixels(a, other.video(), WINDOW[0], WINDOW[1], WINDOW[2], WINDOW[3]) > 200, "another .stx shows other files");
});

test("a .stx floppy with a bad data CRC and a missing sector still lists its files", async function () {
  const st = makeBlankST("TESTDISK", [{ name: "HELLO.TXT", data: "hello" }]);
  const clean = await bootDesktop();
  clean.mountFloppy(0, stFromToStx(st), "stx");
  clean.stepFrames(20);
  openDriveA(clean);
  const core = await bootDesktop();
  // Sectors far from the boot sector, FAT and root directory (the first 14 sectors of track 0).
  const stx = stFromToStx(st, { badCrc: [{ track: 40, side: 0, sector: 3 }], noData: [{ track: 41, side: 1, sector: 9 }] });
  assert.strictEqual(core.mountFloppy(0, stx, "stx"), 0, "PCE accepts the image");
  core.stepFrames(20);
  openDriveA(core);
  assert.strictEqual(diffPixels(clean.video(), core.video(), WINDOW[0], WINDOW[1], WINDOW[2], WINDOW[3]), 0, "the files are listed as on the clean image");
});

test("a guest write on a .stx floppy does not block mounting the next floppy", async function () {
  const core = await bootDesktop();
  core.mountFloppy(0, stFromToStx(makeBlankST("ONE", [{ name: "HELLO.TXT", data: "hello" }])), "stx");
  core.stepFrames(20);
  openDriveA(core);
  const ctrl = core.keyCode("Ctrl");
  core.key(1, ctrl); core.stepFrames(3); typeKey(core, "n"); core.key(2, ctrl); core.stepFrames(60);
  typeKey(core, "x"); typeKey(core, "Return");
  core.stepFrames(1200);
  assert.strictEqual(core.diskModified(0), true, "the machine accepted the write (it only lives in memory)");

  const two = makeBlankST("TWO", [{ name: "OTHER.TXT", data: "different" }]);
  assert.strictEqual(core.mountFloppy(0, two), 0);
  core.stepFrames(20);
  assert.strictEqual(core.diskFlush(0), 0);
  assert.ok(core.readFloppy(0).equals(two), "the next floppy is mounted and holds exactly its own image");
});

// ---- files added to an existing floppy (PCE_STImage.addFiles) ----

const StImage = require("../../web/js/core/st_image.js");

// A program of 2436 bytes (three 1 KB clusters) that writes its last four bytes, "PCST", to
// $3F0 in supervisor mode (Supexec) and ends. Code at the start, the marker at the end: TOS
// must read every cluster of the file for the marker to arrive.
function markerProgram() {
  const MARKER_AT = 2400;
  const text = Buffer.alloc(MARKER_AT + 4);
  Buffer.from([
    0x48, 0x7a, 0x00, 0x0e,              // pea     super(pc)          (super at 16)
    0x3f, 0x3c, 0x00, 0x26,              // move.w  #38,-(sp)          Supexec
    0x4e, 0x4e,                          // trap    #14
    0x5c, 0x8f,                          // addq.l  #6,sp
    0x42, 0x67,                          // clr.w   -(sp)              Pterm0
    0x4e, 0x41,                          // trap    #1
    0x21, 0xfa, (MARKER_AT - 18) >> 8, (MARKER_AT - 18) & 255, 0x03, 0xf0,   // super: move.l marker(pc),$3f0.w
    0x4e, 0x75,                          // rts
  ]).copy(text, 0);
  text.write("PCST", MARKER_AT, "latin1");
  const header = Buffer.alloc(28);
  header.writeUInt16BE(0x601a, 0);
  header.writeUInt32BE(text.length, 2);
  return Buffer.concat([header, text, Buffer.alloc(4)]);   // no relocations
}

function setFat12(img, cluster, value) {
  [512, 4 * 512].forEach(function (fat) {       // a 720K floppy: two FATs of 3 sectors
    const o = fat + Math.floor(cluster * 3 / 2);
    if (cluster & 1) { img[o] = (img[o] & 0x0f) | ((value << 4) & 0xf0); img[o + 1] = (value >> 4) & 0xff; }
    else { img[o] = value & 0xff; img[o + 1] = (img[o + 1] & 0xf0) | ((value >> 8) & 0x0f); }
  });
}

test("TOS runs a program that addFiles put in a new AUTO folder, in clusters that are not contiguous", async function () {
  // Four one-cluster files (clusters 2-5), then the second and third deleted as TOS does:
  // AUTO takes the hole at 3, the program 4, 6 and 7.
  const fill = [1, 2, 3, 4].map(function (n) { return { name: "F" + n, data: new Uint8Array(10) }; });
  const holes = new Uint8Array(StImage.createFloppy({ label: "BOOT", files: fill }));
  [2, 3].forEach(function (slot) { holes[7 * 512 + slot * 32] = 0xe5; });   // root slot 0 is the label
  setFat12(holes, 3, 0); setFat12(holes, 4, 0);
  const result = StImage.addFiles(holes, [{ name: "AUTO/MARK.PRG", data: markerProgram() }]);
  const volume = StImage.openVolume(result.bytes);
  const auto = volume.list(0).find(function (e) { return e.name === "AUTO"; });
  assert.strictEqual(auto.cluster, 3);
  assert.strictEqual(volume.list(auto.cluster)[0].cluster, 4);

  const core = await createCore();
  assert.strictEqual(core.mountFloppy(0, Buffer.from(result.bytes)), 0);
  for (let i = 0; i < BOOT_FRAMES; i++) { core.stepFrame(); core.takeAudio(); }

  const marker = String.fromCharCode(core.peek8(0x3f0), core.peek8(0x3f1), core.peek8(0x3f2), core.peek8(0x3f3));
  assert.strictEqual(marker, "PCST");
});

// ---- ACSI hard disks ----

const Hd = require("../../web/js/core/hd_image.js");

function hdImage(label, files) { return Buffer.from(Hd.create({ sizeMB: 32, label: label, files: files || [] })); }

// _drvbits ($4C2): one bit per drive TOS knows (bit 0 = A:, bit 2 = C:, ...).
function drvbits(core) {
  return ((core.peek8(0x4c2) << 24) | (core.peek8(0x4c3) << 16) | (core.peek8(0x4c4) << 8) | core.peek8(0x4c5)) >>> 0;
}

async function bootWithHardDisks(images) {
  const core = await createCore();
  images.forEach(function (img, unit) { assert.strictEqual(core.attachHd(unit, img), 0); });
  for (let i = 0; i < BOOT_FRAMES; i++) { core.stepFrame(); core.takeAudio(); }
  return core;
}

// Double-clicks the C: icon (third on the desktop, at about 195,38; the cursor starts at 320,200).
function openDriveC(core) {
  for (let i = 0; i < 5; i++) { core.mouse(-25, -32, 0); core.stepFrames(2); }
  core.mouse(0, -2, 0); core.stepFrames(8);
  for (let k = 0; k < 2; k++) { core.mouse(0, 0, 1); core.stepFrames(2); core.mouse(0, 0, 0); core.stepFrames(3); }
  core.stepFrames(200);
}

test("hard disks: EmuTOS sees unit 0 as C: and unit 1 as D:", async function () {
  const none = await bootWithHardDisks([]);
  const one = await bootWithHardDisks([hdImage("ONE")]);
  const two = await bootWithHardDisks([hdImage("ONE"), hdImage("TWO")]);

  assert.strictEqual(drvbits(none), 0x3, "A: and B: only");
  assert.strictEqual(drvbits(one), 0x7, "A:, B: and C:");
  assert.strictEqual(drvbits(two), 0xf, "A:, B:, C: and D:");
  const v = two.video();
  writePng(path.join(OUT, "harddisk.png"), v.width, v.height, v.rgb);
});

test("hard disks: a disk in unit 1 alone is C: (TOS letters the partitions it finds in order)", async function () {
  const core = await createCore();
  assert.strictEqual(core.attachHd(1, hdImage("ONLYD")), 0);
  core.stepFrames(BOOT_FRAMES);

  assert.strictEqual(drvbits(core), 0x7, "C:, not D:");
});

test("hard disks: TOS lists the files of the image in the C: window", async function () {
  const withFiles = await bootWithHardDisks([hdImage("ONE", [{ name: "HELLO.TXT", data: "hello" }, { name: "DATA.BIN", data: Buffer.alloc(3000, 7) }])]);
  const before = withFiles.video();
  openDriveC(withFiles);
  const win1 = withFiles.video();
  assert.ok(diffPixels(before, win1, 0, 20, 640, 400) > 3000, "the C: window opens");

  const other = await bootWithHardDisks([hdImage("TWO", [{ name: "ONLY.TXT", data: "x" }])]);
  openDriveC(other);
  assert.ok(diffPixels(win1, other.video(), 0, 20, 640, 400) > 200, "the listing depends on the image");
});

test("hard disks: a guest write reaches the image file at once, without a flush", async function () {
  const core = await bootWithHardDisks([hdImage("ONE", [{ name: "HELLO.TXT", data: "hello" }])]);
  openDriveC(core);
  assert.strictEqual(core.hdWrites(0), 0, "booting and listing do not write");

  // Ctrl+N creates a folder in the active window; it is named X.
  const ctrl = core.keyCode("Ctrl");
  core.key(1, ctrl); core.stepFrames(3); typeKey(core, "n"); core.key(2, ctrl); core.stepFrames(60);
  typeKey(core, "x"); typeKey(core, "Return");
  core.stepFrames(300);

  assert.ok(core.hdWrites(0) > 0, "the guest wrote to the hard disk");
  const root = Hd.listRoot(core.readHd(0));
  assert.deepStrictEqual(root.map(function (e) { return e.name; }).sort(), ["HELLO.TXT", "X"]);
  assert.strictEqual(root.find(function (e) { return e.name === "X"; }).attr & 0x10, 0x10, "X is a directory");
  assert.strictEqual(Buffer.from(Hd.readFile(core.readHd(0), "HELLO.TXT")).toString(), "hello", "the old file is intact");
});

// pce_st_hd_activity bits: unit * 2 = read, unit * 2 + 1 = write.
const HD_C_READ = 1, HD_C_WRITE = 2, HD_D_READ = 4, HD_D_WRITE = 8;

test("hard disks: booting reads C: and D:, reported once as activity, without writes", async function () {
  const core = await bootWithHardDisks([hdImage("ONE"), hdImage("TWO")]);

  const seen = core.hdActivity();

  assert.strictEqual(seen, HD_C_READ | HD_D_READ, "TOS read both disks at boot");
  assert.strictEqual(core.hdActivity(), 0, "reading the activity clears it");
});

test("hard disks: creating a folder on C: is a write on C: only", async function () {
  const core = await bootWithHardDisks([hdImage("ONE", [{ name: "HELLO.TXT", data: "hello" }]), hdImage("TWO")]);
  openDriveC(core);
  core.hdActivity();

  const ctrl = core.keyCode("Ctrl");
  core.key(1, ctrl); core.stepFrames(3); typeKey(core, "n"); core.key(2, ctrl); core.stepFrames(60);
  typeKey(core, "x"); typeKey(core, "Return");
  core.stepFrames(300);
  const seen = core.hdActivity();

  assert.strictEqual(seen & HD_C_WRITE, HD_C_WRITE, "C: was written");
  assert.strictEqual(seen & (HD_D_READ | HD_D_WRITE), 0, "D: was not touched");
});

test("hard disks: without hard disks there is no activity, and a disk alone in unit 1 reports unit 1", async function () {
  const none = await bootWithHardDisks([]);
  const onlyD = await createCore();
  assert.strictEqual(onlyD.attachHd(1, hdImage("ONLYD")), 0);
  onlyD.stepFrames(BOOT_FRAMES);

  assert.strictEqual(none.hdActivity(), 0);
  assert.strictEqual(onlyD.hdActivity(), HD_D_READ, "the unit, not the letter TOS gives it (C:)");
});

test("hard disks: a disk attached while the machine runs appears only after a reset", async function () {
  const core = await bootWithHardDisks([]);
  assert.strictEqual(core.attachHd(0, hdImage("LATE")), 0);
  assert.strictEqual(core.hdAttached(0), true);
  core.stepFrames(100);
  assert.strictEqual(drvbits(core), 0x3, "TOS does not notice a disk that arrives after boot");

  core.M._pce_st_reset();
  core.stepFrames(BOOT_FRAMES);
  assert.strictEqual(drvbits(core), 0x7, "after a reset C: is there");
});

test("hard disks: detaching keeps the image file and C: is gone after a reset", async function () {
  const img = hdImage("ONE", [{ name: "HELLO.TXT", data: "hello" }]);
  const core = await bootWithHardDisks([img]);
  assert.strictEqual(core.detachHd(0), 0);
  assert.strictEqual(core.hdAttached(0), false);

  core.M._pce_st_reset();
  core.stepFrames(BOOT_FRAMES);
  assert.strictEqual(drvbits(core), 0x3);
  assert.ok(core.readHd(0).equals(img), "the file is left as it was");
  assert.strictEqual(core.detachHd(0), 0, "detaching an empty unit is not an error");
});

test("hard disks: attach refuses a unit other than 0 and 1, and a missing file", async function () {
  const core = await createCore();

  assert.strictEqual(core.attachHd(2, hdImage("ONE")), 1);
  assert.strictEqual(core.hdAttached(2), false);
  const p = core.M._malloc(16); core.M.stringToUTF8("/no/such.img", p, 16);
  assert.strictEqual(core.M._pce_st_hd_attach(0, p), 2);
  core.M._free(p);
  assert.strictEqual(core.hdAttached(0), false);
  assert.strictEqual(core.detachHd(5), 1);
  assert.strictEqual(core.hdWrites(7), 0);
});

// ---- driving the floppy controller directly (no program in the guest) ----

const DMA_BUFFER = 0x20000;

function fdcWait(core) {
  core.M._pce_st_poke16(0xff8606, 0x0080);
  for (let i = 0; i < 1500; i++) {
    core.stepCycles(8000);
    core.M._pce_st_poke16(0xff8606, 0x0080);
    if ((core.M._pce_st_peek16(0xff8604) & 1) === 0) return;
  }
  throw new Error("the floppy controller stayed busy");
}

function fdcCommand(core, cmd) {
  core.M._pce_st_poke16(0xff8606, 0x0080);
  core.M._pce_st_poke16(0xff8604, cmd);
  fdcWait(core);
}

// Runs a Read Sector (sectors = 1) or a Read Track (sectors = 13, about 6.5 KB) on drive A,
// side 0, track 0 and returns what the DMA chip delivered to memory.
function fdcRead(core, cmd, sectorNumber, sectors) {
  const M = core.M;
  M._pce_st_poke8(0xff8800, 14); M._pce_st_poke8(0xff8802, 0x05);   // drive A, side 0
  fdcCommand(core, 0x03);                                          // Restore
  M._pce_st_poke8(0xff860d, DMA_BUFFER & 255); M._pce_st_poke8(0xff860b, (DMA_BUFFER >> 8) & 255); M._pce_st_poke8(0xff8609, DMA_BUFFER >> 16);
  M._pce_st_poke16(0xff8606, 0x0190); M._pce_st_poke16(0xff8606, 0x0090);   // read direction, empty FIFO
  M._pce_st_poke16(0xff8604, sectors);                                      // sector count
  M._pce_st_poke16(0xff8606, 0x0084); M._pce_st_poke16(0xff8604, sectorNumber);
  fdcCommand(core, cmd);
  const out = Buffer.alloc(sectors * 512);
  for (let i = 0; i < out.length; i++) out[i] = M._pce_st_peek8(DMA_BUFFER + i);
  return out;
}

// The 512 bytes after the first data mark of a Read Track. The controller reports the first
// sync byte of a mark as another value, so the mark shows as "A1 A1 FB" (this is also how
// the track images inside Pasti files look).
function firstDataField(track) {
  const at = track.indexOf(Buffer.from([0xa1, 0xa1, 0xfb]));
  assert.ok(at >= 0, "the track holds a data mark");
  return track.subarray(at + 3, at + 3 + 512);
}

// A Pasti image whose raw track image and sector table disagree on sector 1 of track 0, as
// they do on protected disks: the table says 0x55, the track image says 0xAA.
function disagreeingStx() {
  const st = makeBlankST("TESTDISK", []);
  st.fill(0x55, 0, 512);
  const image = trackImage(0, 0, function (s) { return Buffer.alloc(512, s === 1 ? 0xaa : 0x55); });
  return stFromToStx(st, { images: [{ track: 0, side: 0, image: image }] });
}

test("a .stx floppy: Read Sector sees the sector table and Read Track sees the raw track image", async function () {
  const core = await bootDesktop();
  assert.strictEqual(core.mountStx(0, disagreeingStx()), 0);

  assert.ok(fdcRead(core, 0x80, 1, 1).equals(Buffer.alloc(512, 0x55)), "Read Sector returns the table's data");
  assert.ok(firstDataField(fdcRead(core, 0xe0, 0, 13)).equals(Buffer.alloc(512, 0xaa)), "Read Track returns the track image's data");
  assert.ok(fdcRead(core, 0x80, 1, 1).equals(Buffer.alloc(512, 0x55)), "Read Sector sees the table again after a Read Track");
});

test("a .stx floppy without the raw view returns the table's data to Read Track too", async function () {
  const core = await bootDesktop();
  assert.strictEqual(core.mountStx(0, disagreeingStx(), { raw: false }), 0);

  assert.ok(firstDataField(fdcRead(core, 0xe0, 0, 13)).equals(Buffer.alloc(512, 0x55)), "without the raw view, the track is the sector view");
});

test("the raw view of a .stx floppy does not outlive the floppy", async function () {
  const core = await bootDesktop();
  assert.strictEqual(core.mountStx(0, disagreeingStx()), 0);
  const plain = makeBlankST("PLAIN", []);
  plain.fill(0x33, 0, 512);
  core.msg("disk.eject", "0");
  core.M._pce_st_stx_raw_clear(0);
  assert.strictEqual(core.mountFloppy(0, plain), 0);

  assert.ok(firstDataField(fdcRead(core, 0xe0, 0, 13)).equals(Buffer.alloc(512, 0x33)), "Read Track on a plain floppy reads that floppy");
});

test("snapshot: dumping WASM memory and restoring it in another instance continues identically", async function () {
  const a = await createCore();
  a.stepFrames(1400);
  a.mountFloppy(0, makeBlankST("SNAP", [{ name: "HELLO.TXT", data: "hello" }]));
  a.mouse(7, 4, 0);
  a.stepFrames(60);
  const snap = Buffer.from(a.M.HEAPU8);
  assert.ok(snap.length > 1 << 20);

  // Another instance: initialized the same way, the floppy file is recreated (it
  // lives in JS's file system, not in WASM memory) and the memory is restored.
  const b = await createCore();
  b.M.FS.mkdir("/disks");
  b.M.FS.writeFile("/disks/fd0.st", a.readFloppy(0));
  assert.strictEqual(b.M.HEAPU8.length, snap.length, "same amount of memory");
  b.M.HEAPU8.set(snap);
  assert.strictEqual(b.hash(), a.hash(), "the restored state matches");

  a.mouse(-3, 2, 1); b.mouse(-3, 2, 1);
  a.stepFrames(150); b.stepFrames(150);
  assert.strictEqual(b.hash(), a.hash(), "they still match after running on");
  assert.strictEqual(a.diskFlush(0), 0);
  assert.strictEqual(b.diskFlush(0), 0);
  assert.ok(a.readFloppy(0).equals(b.readFloppy(0)), "the floppy matches too");
});

test("color mode: boots at 320x200 with several colors", async function () {
  const cfg = require("./harness.js").DEFAULT_CFG.replace("mono = 1", "mono = 0");
  const core = await createCore({ cfg: cfg });
  for (let i = 0; i < 2500; i++) { core.stepFrame(); core.takeAudio(); }
  const v = core.video();
  assert.strictEqual(v.width, 320);
  assert.strictEqual(v.height, 200);
  const colors = new Set();
  for (let i = 0; i < v.rgb.length; i += 3) colors.add(v.rgb[i] << 16 | v.rgb[i + 1] << 8 | v.rgb[i + 2]);
  assert.ok(colors.size >= 3, "distinct colors: " + colors.size);
  writePng(path.join(OUT, "color.png"), v.width, v.height, v.rgb);
});

test("the joystick is driven by the numeric keypad while joystick mode is on", async function () {
  const core = await createCore();
  core.stepFrames(60);
  const press = function (name) { core.key(1, core.keyCode(name)); core.stepFrames(2); };
  const release = function (name) { core.key(2, core.keyCode(name)); core.stepFrames(2); };
  // Mode off: the keypad is just a keypad, the joystick does not move.
  assert.strictEqual(core.joystickMode(), 0);
  press("KP_8"); release("KP_8");
  assert.strictEqual(core.joystickState(1), 0);
  // Mode 1 = port 1: directions combine and fire is bit 7.
  core.setJoystickMode(1);
  assert.strictEqual(core.joystickMode(), 1);
  press("KP_8");
  assert.strictEqual(core.joystickState(1), 0x01, "up");
  press("KP_4");
  assert.strictEqual(core.joystickState(1), 0x05, "up + left");
  press("KP_0");
  assert.strictEqual(core.joystickState(1), 0x85, "up + left + fire");
  release("KP_8"); release("KP_4"); release("KP_0");
  assert.strictEqual(core.joystickState(1), 0, "released");
  press("KP_2"); press("KP_6");
  assert.strictEqual(core.joystickState(1), 0x0a, "down + right");
  release("KP_2"); release("KP_6");
  assert.strictEqual(core.joystickState(0), 0, "port 0 is untouched");
  // Mode 2 = port 0.
  core.setJoystickMode(2);
  press("KP_6");
  assert.strictEqual(core.joystickState(0), 0x08, "port 0 right");
  release("KP_6");
});

test("the core reports its interface version (the page refuses a mismatched .wasm)", async function () {
  const core = await createCore();
  assert.strictEqual(core.M._pce_st_api_version(), 7);
});

test("PCE messages work (emu.pause is accepted, an unknown message is not)", async function () {
  const core = await createCore();
  assert.strictEqual(core.msg("emu.pause", "0"), 0);
  assert.notStrictEqual(core.msg("no.such.message", "1"), 0);
});

// ---- video timing: lines per frame and Timer B events ----

const MFP_TBCR = 0xfffa1b;
const MFP_TBDR = 0xfffa21;
const SYNC_MODE = 0xff820a;

// Counts the Timer B events (end of a displayed line) in one whole frame. Timer B runs in
// event count mode; EmuTOS does not use it. The counter starts at 255 and counts down.
function timerBEventsInOneFrame(core) {
  core.poke8(MFP_TBCR, 0);
  core.poke8(MFP_TBDR, 255);
  core.stepFrame(); // a frame boundary: the next frame starts at line 0
  core.poke8(MFP_TBDR, 255);
  core.poke8(MFP_TBCR, 8);
  core.stepFrame();
  core.poke8(MFP_TBCR, 0);
  return 255 - core.peek8(MFP_TBDR);
}

test("timer B counts one event for each displayed line: 200 in color", async function () {
  const cfg = require("./harness.js").DEFAULT_CFG.replace("mono = 1", "mono = 0");
  const core = await createCore({ cfg: cfg });
  core.stepFrames(400);
  assert.strictEqual(timerBEventsInOneFrame(core), 200);
});

test("timer B counts one event for each displayed line: 400 in mono", async function () {
  const core = await createCore();
  core.stepFrames(400);
  // 400 events do not fit in the 8-bit counter. Reload value 100: after 400 events, that is
  // four whole periods, the counter is back at 100 (an extra event would leave 99).
  core.poke8(MFP_TBCR, 0);
  core.poke8(MFP_TBDR, 100);
  core.stepFrame(); // a frame boundary
  core.poke8(MFP_TBDR, 100);
  core.poke8(MFP_TBCR, 8);
  core.stepFrame();
  core.poke8(MFP_TBCR, 0);
  assert.strictEqual(core.peek8(MFP_TBDR), 100);
});

test("a frame lasts exactly 313 lines of 512 cycles at 50 Hz (263 of 508 at 60 Hz)", async function () {
  const cfg = require("./harness.js").DEFAULT_CFG.replace("mono = 1", "mono = 0");
  const core = await createCore({ cfg: cfg });
  core.stepFrames(400);
  const pal = (core.peek8(SYNC_MODE) & 2) !== 0;
  core.stepFrame();
  const c0 = core.clock();
  core.stepFrames(20);
  // A step ends at the end of an instruction, so the total may be off by a few cycles; a
  // frame with one line too many would be 508 or 512 cycles off for each frame.
  const expected = 20 * (pal ? 313 * 512 : 263 * 508);
  assert.ok(Math.abs((core.clock() - c0) - expected) <= 32, "cycles in 20 frames: " + (core.clock() - c0) + ", expected " + expected);
});

const SHIFT_MODE = 0xff8260;

// Steps to the middle of the next frame (about line 100) and returns. A frame ends when the
// vertical blank starts, at line 200; a frame has 313 lines of 512 cycles at 50 Hz (sync mode
// bit 1 set) and 263 lines of 508 cycles at 60 Hz.
function stepToLine100(core) {
  const pal = (core.peek8(0xff820a) & 2) !== 0;
  core.stepFrame();
  core.stepCycles(((pal ? 313 : 263) - 200 + 100) * (pal ? 512 : 508));
}

test("a frame that goes from low to medium resolution is 640 wide and the lines drawn before are doubled", async function () {
  const cfg = require("./harness.js").DEFAULT_CFG.replace("mono = 1", "mono = 0");
  const core = await createCore({ cfg: cfg });
  core.stepFrames(2500); // the desktop is drawn
  core.stepFrame();
  const plain = core.video();
  assert.strictEqual(plain.width, 320);
  assert.strictEqual(plain.height, 200);

  stepToLine100(core);
  core.poke8(SHIFT_MODE, 1); // medium resolution from here down
  core.stepFrame();
  const mixed = core.video();
  core.poke8(SHIFT_MODE, 0);

  assert.strictEqual(mixed.width, 640);
  assert.strictEqual(mixed.height, 200);
  // The desktop does not change between the two frames: rows 0-59 of the mixed frame are the
  // plain rows with each pixel twice.
  let wrong = 0;
  let colored = 0;
  for (let y = 0; y < 60; y++) {
    for (let x = 0; x < 320; x++) {
      const ref = plain.rgb.subarray((y * 320 + x) * 3, (y * 320 + x) * 3 + 3);
      for (let k = 0; k < 2; k++) {
        const got = mixed.rgb.subarray((y * 640 + x * 2 + k) * 3, (y * 640 + x * 2 + k) * 3 + 3);
        if (!ref.equals(got)) wrong++;
      }
      if (ref[0] !== 255 || ref[1] !== 255 || ref[2] !== 255) colored++;
    }
  }
  assert.strictEqual(wrong, 0, "pixels of the top rows that differ from the doubled plain frame");
  assert.ok(colored > 100, "the rows compared are not blank: " + colored + " pixels that are not white");
});

test("after a mixed frame the screen goes back to 320 wide when no line is medium resolution", async function () {
  const cfg = require("./harness.js").DEFAULT_CFG.replace("mono = 1", "mono = 0");
  const core = await createCore({ cfg: cfg });
  core.stepFrames(400);
  stepToLine100(core);
  core.poke8(SHIFT_MODE, 1);
  core.stepFrame();
  core.poke8(SHIFT_MODE, 0);
  assert.strictEqual(core.video().width, 640);
  // The frame that starts right after a mixed one is still 640 wide (low resolution lines are
  // doubled), and the one after it is 320.
  core.stepFrame();
  assert.strictEqual(core.video().width, 640);
  core.stepFrame();
  assert.strictEqual(core.video().width, 320);
  assert.strictEqual(core.video().height, 200);
});

(async function main() {
  const only = process.argv.find(function (a) { return a.indexOf("--only=") === 0; });
  const filter = only ? only.slice(7) : null;
  let failed = 0;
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
  console.log(failed ? failed + " test(s) failed" : "all tests passed");
  process.exit(failed ? 1 : 0);
})();
