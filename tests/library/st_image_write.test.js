/* global __dirname, console, process, require */
// Adding files to an existing floppy image (PCE_STImage.addFiles in web/js/core/st_image.js).

const assert = require("node:assert/strict");
const path = require("node:path");
const image = require(path.join(__dirname, "..", "..", "web", "js", "core", "st_image.js"));

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

const DATE = new Date(2026, 11, 4, 15, 30, 20);
function bytes(length, seed) { return new Uint8Array(length).map(function (_, i) { return (i * 7 + (seed || 0)) & 255; }); }
function text(s) { return new Uint8Array(Buffer.from(s)); }
function add(img, files, options) { return image.addFiles(img, files, Object.assign({ date: DATE }, options || {})); }

// A blank FAT12 floppy of any geometry (what TOS formats: 2 FATs, 2 sectors per cluster).
function blankFloppy(tracks, sides, spt, spf, rootEntries) {
  const total = tracks * sides * spt;
  const img = new Uint8Array(total * 512);
  const view = new DataView(img.buffer);
  img[0] = 0xe9;
  view.setUint16(11, 512, true); img[13] = 2; view.setUint16(14, 1, true); img[16] = 2;
  view.setUint16(17, rootEntries, true); view.setUint16(19, total, true); img[21] = 0xf9;
  view.setUint16(22, spf, true); view.setUint16(24, spt, true); view.setUint16(26, sides, true);
  for (let f = 0; f < 2; f++) { const o = (1 + f * spf) * 512; img[o] = 0xf9; img[o + 1] = 0xff; img[o + 2] = 0xff; }
  return img;
}
// Free clusters of a FAT12 image, from its first FAT.
function freeClusters(img) {
  const view = new DataView(img.buffer, img.byteOffset);
  const spf = view.getUint16(22, true), rootEntries = view.getUint16(17, true), total = view.getUint16(19, true);
  const dataStart = 1 + 2 * spf + rootEntries * 32 / 512, count = Math.floor((total - dataStart) / 2);
  let free = 0;
  for (let c = 2; c < count + 2; c++) {
    const o = 512 + Math.floor(c * 3 / 2), v = img[o] | (img[o + 1] << 8);
    if ((c & 1 ? v >> 4 : v & 0xfff) === 0) free++;
  }
  return free;
}
function clusterChain(img, first) {
  const out = [];
  for (let c = first; c >= 2 && c < 0xff8; ) {
    out.push(c);
    const o = 512 + Math.floor(c * 3 / 2), v = img[o] | (img[o + 1] << 8);
    c = c & 1 ? v >> 4 : v & 0xfff;
  }
  return out;
}
function files(img) { return image.verify(img).files.map(function (f) { return f.path + ":" + f.size; }).sort(); }
function assertValid(img) { const r = image.verify(img); assert.deepEqual(r.errors, []); assert.equal(r.valid, true); }
function readPath(img, p) {
  const volume = image.openVolume(img);
  let cluster = 0, entry = null;
  p.split("/").forEach(function (part) {
    entry = volume.list(cluster).find(function (e) { return e.name === part; });
    assert.ok(entry, part + " exists");
    cluster = entry.cluster;
  });
  return volume.read(entry);
}

test("files are added to the root of a blank floppy and read back exactly", function () {
  const blank = image.createFloppy({ label: "WORK" });
  const big = bytes(5000, 3);

  const result = add(blank, [{ name: "My Game v2.prg", data: big }, { name: "readme.txt", data: text("hi") }, { name: "empty.dat", data: new Uint8Array(0) }]);

  assert.deepEqual(result.added, ["MYGAMEV2.PRG", "README.TXT", "EMPTY.DAT"]);
  assert.deepEqual(result.replaced, []);
  assertValid(result.bytes);
  assert.deepEqual(files(result.bytes), ["EMPTY.DAT:0", "MYGAMEV2.PRG:5000", "README.TXT:2"]);
  assert.deepEqual(readPath(result.bytes, "MYGAMEV2.PRG"), big);
  assert.equal(image.openVolume(result.bytes).label, "WORK", "the label is kept");
  assert.equal(freeClusters(result.bytes), freeClusters(blank) - 5 - 1, "5000 bytes take 5 clusters, 2 bytes take 1, an empty file none");
});

test("the image passed in is not changed", function () {
  const blank = image.createFloppy({ label: "WORK" });
  const copy = new Uint8Array(blank);

  add(blank, [{ name: "A.TXT", data: text("a") }]);

  assert.deepEqual(blank, copy);
});

test("an entry gets the date, the archive attribute, its first cluster and its size; both FATs match", function () {
  const result = add(image.createFloppy({}), [{ name: "A.TXT", data: bytes(1500) }]);
  const img = result.bytes, view = new DataView(img.buffer);
  const at = 7 * 512;   // the first root entry (720K: 1 boot sector, 2 FATs of 3 sectors)

  assert.equal(Buffer.from(img.subarray(at, at + 11)).toString("latin1"), "A       TXT");
  assert.equal(img[at + 11], 0x20);
  assert.equal(view.getUint16(at + 24, true), ((2026 - 1980) << 9) | (12 << 5) | 4);
  assert.equal(view.getUint16(at + 22, true), (15 << 11) | (30 << 5) | 10);
  assert.equal(view.getUint16(at + 26, true), 2);
  assert.equal(view.getUint32(at + 28, true), 1500);
  assert.deepEqual(img.subarray(512, 4 * 512), img.subarray(4 * 512, 7 * 512));
});

test("paths create folders, and a second upload enters the folders that exist", function () {
  const first = add(image.createFloppy({}), [{ name: "game/data/map.dat", data: text("map") }]).bytes;

  const second = add(first, [{ name: "GAME/RUN.PRG", data: text("run") }, { name: "game/data/level2.dat", data: text("two") }]);

  assertValid(second.bytes);
  assert.deepEqual(second.added, ["GAME/DATA/LEVEL2.DAT", "GAME/RUN.PRG"]);
  assert.deepEqual(files(second.bytes), ["GAME/DATA/LEVEL2.DAT:3", "GAME/DATA/MAP.DAT:3", "GAME/RUN.PRG:3"]);
  assert.equal(image.openVolume(second.bytes).list(0).length, 1, "one GAME folder, not two");
  assert.equal(Buffer.from(readPath(second.bytes, "GAME/DATA/LEVEL2.DAT")).toString(), "two");
});

test("a new folder has . pointing at itself and .. at its parent (0 for the root)", function () {
  const img = add(image.createFloppy({}), [{ name: "A/B/F.TXT", data: text("f") }]).bytes;
  const volume = image.openVolume(img);
  const a = volume.list(0)[0], b = volume.list(a.cluster)[0];
  const dir = function (cluster) { return (14 + (cluster - 2) * 2) * 512; };   // 720K: data starts at sector 14
  const view = new DataView(img.buffer);

  assert.equal(Buffer.from(img.subarray(dir(b.cluster), dir(b.cluster) + 11)).toString("latin1"), ".          ");
  assert.equal(view.getUint16(dir(b.cluster) + 26, true), b.cluster);
  assert.equal(Buffer.from(img.subarray(dir(b.cluster) + 32, dir(b.cluster) + 43)).toString("latin1"), "..         ");
  assert.equal(view.getUint16(dir(b.cluster) + 32 + 26, true), a.cluster);
  assert.equal(view.getUint16(dir(a.cluster) + 32 + 26, true), 0);
});

test("files go into the folder given by its cluster", function () {
  const img = add(image.createFloppy({}), [{ name: "DOCS/A.TXT", data: text("a") }]).bytes;
  const docs = image.openVolume(img).list(0)[0];

  const result = add(img, [{ name: "B.TXT", data: text("b") }], { folder: docs.cluster });

  assert.deepEqual(result.added, ["B.TXT"], "paths are relative to the folder");
  assert.deepEqual(files(result.bytes), ["DOCS/A.TXT:1", "DOCS/B.TXT:1"]);
});

test("a cluster that is not a folder is refused", function () {
  const img = add(image.createFloppy({}), [{ name: "A.TXT", data: bytes(100) }, { name: "DOCS/B.TXT", data: text("b") }]).bytes;
  const fileCluster = image.openVolume(img).list(0).find(function (e) { return e.name === "A.TXT"; }).cluster;

  assert.throws(function () { add(img, [{ name: "X", data: text("x") }], { folder: fileCluster }); }, { code: "bad_folder" });
  assert.throws(function () { add(img, [{ name: "X", data: text("x") }], { folder: 2000 }); }, { code: "bad_folder" });
});

test("a file that exists is not replaced unless asked: every conflict is listed and nothing is written", function () {
  const img = add(image.createFloppy({}), [{ name: "A.TXT", data: text("old") }, { name: "D/B.TXT", data: text("old") }]).bytes;

  let error = null;
  try { add(img, [{ name: "a.txt", data: text("new") }, { name: "d/b.txt", data: text("new") }, { name: "C.TXT", data: text("c") }]); } catch (err) { error = err; }

  assert.equal(error && error.code, "exists");
  assert.deepEqual(error.conflicts, ["D/B.TXT", "A.TXT"]);
});

test("with replace, a file's contents are replaced and its old clusters are freed", function () {
  const img = add(image.createFloppy({}), [{ name: "A.TXT", data: bytes(5000) }]).bytes;

  const result = add(img, [{ name: "A.TXT", data: text("short") }], { replace: true });

  assertValid(result.bytes);
  assert.deepEqual(result.replaced, ["A.TXT"]);
  assert.deepEqual(result.added, ["A.TXT"]);
  assert.deepEqual(files(result.bytes), ["A.TXT:5"]);
  assert.equal(Buffer.from(readPath(result.bytes, "A.TXT")).toString(), "short");
  assert.equal(freeClusters(result.bytes), freeClusters(image.createFloppy({})) - 1);
});

test("a file fills free clusters wherever they are (a fragmented floppy)", function () {
  // Three files of one cluster each, then the middle one deleted by hand, as TOS does.
  let img = add(image.createFloppy({}), [{ name: "A", data: bytes(10) }, { name: "B", data: bytes(10) }, { name: "C", data: bytes(10) }]).bytes;
  img = new Uint8Array(img);
  img[7 * 512 + 32] = 0xe5;                                   // B's entry
  for (const fat of [512, 4 * 512]) { img[fat + 4] &= 0x0f; img[fat + 5] = 0; }   // cluster 3 free
  const data = bytes(3000, 9);

  const result = add(img, [{ name: "BIG.PRG", data: data }]);

  assertValid(result.bytes);
  const entry = image.openVolume(result.bytes).list(0).find(function (e) { return e.name === "BIG.PRG"; });
  assert.deepEqual(clusterChain(result.bytes, entry.cluster), [3, 5, 6]);
  assert.deepEqual(readPath(result.bytes, "BIG.PRG"), data);
  assert.equal(new DataView(result.bytes.buffer).getUint16(7 * 512 + 32 + 26, true), 3, "the deleted entry's slot is reused");
});

test("a folder that runs out of slots grows by a cluster", function () {
  const many = [];
  for (let i = 0; i < 40; i++) many.push({ name: "BIG/F" + i + ".TXT", data: new Uint8Array([i]) });
  const first = add(image.createFloppy({}), many).bytes;
  const more = [];
  for (let i = 40; i < 70; i++) more.push({ name: "BIG/F" + i + ".TXT", data: new Uint8Array([i]) });

  const result = add(first, more);

  assertValid(result.bytes);
  const big = image.openVolume(result.bytes).list(0)[0];
  assert.equal(image.openVolume(result.bytes).list(big.cluster).length, 70);
  assert.equal(clusterChain(result.bytes, big.cluster).length, 3, "72 entries (with . and ..) need three 1 KB clusters");
  assert.deepEqual(Array.from(readPath(result.bytes, "BIG/F69.TXT")), [69]);
});

test("a full root folder is refused", function () {
  const label = image.createFloppy({ label: "FULL" });
  const fill = [];
  for (let i = 0; i < 111; i++) fill.push({ name: "F" + i, data: new Uint8Array(0) });
  const full = add(label, fill).bytes;

  assert.throws(function () { add(full, [{ name: "ONE.MORE", data: new Uint8Array(0) }]); }, { code: "dir_full" });
  assert.deepEqual(add(full, [{ name: "F0", data: text("x") }], { replace: true }).replaced, ["F0"], "replacing needs no new slot");
});

test("exactly the free space fits; one byte more is refused", function () {
  const blank = image.createFloppy({});
  const free = freeClusters(blank) * 1024;

  assert.equal(freeClusters(add(blank, [{ name: "ALL.BIN", data: new Uint8Array(free) }]).bytes), 0);
  assert.throws(function () { add(blank, [{ name: "ALL.BIN", data: new Uint8Array(free + 1) }]); }, { code: "no_space", message: /713 KB free/ });
});

test("new names that shorten alike get ~N; an existing name is a conflict, not renamed", function () {
  const img = add(image.createFloppy({}), [{ name: "LONGNAME.TXT", data: text("0") }]).bytes;

  const fresh = add(image.createFloppy({}), [{ name: "longname1.txt", data: text("1") }, { name: "longname2.txt", data: text("2") }]);
  assert.deepEqual(fresh.added, ["LONGNAME.TXT", "LONGNA~2.TXT"]);
  assert.throws(function () { add(img, [{ name: "longname1.txt", data: text("1") }, { name: "longname2.txt", data: text("2") }]); },
    { code: "exists", conflicts: ["LONGNAME.TXT"] });
  const replaced = add(img, [{ name: "longname1.txt", data: text("1") }, { name: "longname2.txt", data: text("2") }], { replace: true });
  assert.deepEqual(replaced.added, ["LONGNAME.TXT", "LONGNA~2.TXT"]);
  assert.deepEqual(replaced.replaced, ["LONGNAME.TXT"]);
});

test("a file over a folder, or a folder over a file, is refused", function () {
  const img = add(image.createFloppy({}), [{ name: "GAME/RUN.PRG", data: text("r") }, { name: "DATA", data: text("d") }]).bytes;

  assert.throws(function () { add(img, [{ name: "game", data: text("x") }], { replace: true }); }, { code: "name_clash" });
  assert.throws(function () { add(img, [{ name: "data/x.txt", data: text("x") }]); }, { code: "name_clash" });
});

test("floppies of other geometries (360K, 800K) take files too", function () {
  [[80, 1, 9, 360], [80, 2, 10, 800]].forEach(function (g) {
    const blank = blankFloppy(g[0], g[1], g[2], 3, 112);
    assert.equal(blank.length, g[3] * 1024);

    const result = add(blank, [{ name: "GAME/RUN.PRG", data: bytes(4000, 1) }]);

    assertValid(result.bytes);
    assert.deepEqual(readPath(result.bytes, "GAME/RUN.PRG"), bytes(4000, 1), g[3] + "K");
  });
});

test("what is not a FAT12 floppy, or a nameless file, is refused", function () {
  assert.throws(function () { add(new Uint8Array(737280), [{ name: "A", data: text("a") }]); }, { code: "not_fat" });
  assert.throws(function () { add(new Uint8Array(100), [{ name: "A", data: text("a") }]); }, { code: "not_fat" });
  assert.throws(function () { add(null, []); }, { code: "not_fat" });
  assert.throws(function () { add(image.createFloppy({}), [{ name: "/", data: text("a") }]); }, { code: "bad_name" });
});

(function main() {
  let failed = 0;
  for (const t of tests) {
    try { t.fn(); } catch (err) { failed++; console.error("FAIL - " + t.name + "\n" + (err && err.stack ? err.stack : err)); }
  }
  if (failed) { console.error(failed + " test(s) failed"); process.exit(1); }
  console.log("st_image_write.test.js passed (" + tests.length + " tests)");
})();
