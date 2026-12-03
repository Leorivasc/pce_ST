/* global __dirname, console, process, require */
// ACSI hard-disk images (web/js/core/hd_image.js). The layout is checked at fixed byte
// offsets (the AHDI root sector and the GEMDOS boot sector), not only through the module's
// own reader, so a symmetric mistake in writer and reader would still be caught.

const assert = require("node:assert/strict");
const path = require("node:path");
const Hd = require(path.join(__dirname, "..", "..", "web", "js", "core", "hd_image.js"));

const MB = 1024 * 1024;
const be32 = (b, at) => Buffer.from(b.buffer, b.byteOffset, b.length).readUInt32BE(at);
const le16 = (b, at) => Buffer.from(b.buffer, b.byteOffset, b.length).readUInt16LE(at);
const ascii = (b, at, n) => Buffer.from(b.subarray(at, at + n)).toString("latin1");

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

test("a 32 MB disk has an AHDI root sector with one BGM partition from sector 2 to the end", function () {
  const img = Hd.create({ sizeMB: 32 });

  assert.equal(img.length, 32 * MB);
  assert.equal(be32(img, 0x1c2), 65536, "hd_siz: total sectors");
  assert.equal(img[0x1c6], 0x01, "partition 0 exists");
  assert.equal(ascii(img, 0x1c7, 3), "BGM");
  assert.equal(be32(img, 0x1ca), 2, "starts at sector 2");
  assert.equal(be32(img, 0x1ce), 65534, "runs to the last sector");
  assert.equal(img[0x1d2], 0x00, "partition 1 is empty");
  assert.notEqual(img[0x1fe] << 8 | img[0x1ff], 0x55aa, "not mistaken for a DOS master boot record");
});

test("a 32 MB disk uses 1024-byte logical sectors and stays under 16384 clusters", function () {
  const img = Hd.create({ sizeMB: 32 });
  const boot = 2 * 512;

  assert.equal(le16(img, boot + 0x0b), 1024, "bytes per sector");
  assert.equal(img[boot + 0x0d], 2, "sectors per cluster");
  assert.equal(le16(img, boot + 0x0e), 1, "reserved sectors");
  assert.equal(img[boot + 0x10], 2, "FATs");
  assert.equal(le16(img, boot + 0x11), 256, "root entries");
  assert.equal(le16(img, boot + 0x13), 32767, "logical sectors");
  assert.equal(img[boot + 0x15], 0xf8, "media byte");
  assert.equal(le16(img, boot + 0x16), 32, "sectors per FAT");
  assert.equal(Hd.geometry(32).clusters, 16347);
  // Both FAT copies start with the media marker: FAT 1 at logical sector 1, FAT 2 after it.
  assert.deepEqual(Array.from(img.subarray(boot + 1024, boot + 1028)), [0xf8, 0xff, 0xff, 0xff]);
  assert.deepEqual(Array.from(img.subarray(boot + 1024 + 32 * 1024, boot + 1024 + 32 * 1024 + 4)), [0xf8, 0xff, 0xff, 0xff]);
});

test("a 16 MB disk is a GEM partition with 512-byte sectors", function () {
  const g = Hd.geometry(16);

  assert.deepEqual(g.partition, { id: "GEM", start: 2, size: 32766 });
  assert.equal(g.bpb.bytesPerSector, 512);
  assert.equal(g.bpb.sectors, 32766);
  assert.equal(g.bpb.sectorsPerFat, 64);
  assert.equal(g.clusters, 16310);
});

test("the smallest disk (5 MB) still has enough clusters to be FAT16", function () {
  const g = Hd.geometry(5);

  assert.equal(g.clusters, 5090);
  assert.ok(g.clusters >= 4085, "FAT12 would start below 4085 clusters");
  assert.equal(Hd.create({ sizeMB: 5 }).length, 5 * MB);
});

test("the size defaults to 32 MB", function () {
  assert.equal(Hd.DEFAULT_MB, 32);
  assert.equal(Hd.create().length, 32 * MB);
});

test("files and the volume label are written to the root directory", function () {
  const img = Hd.create({ sizeMB: 32, label: "PCE_ST HD", files: [{ name: "hello.txt", data: "hello atari st\r\n" }] });
  const rootAt = 2 * 512 + (1 + 2 * 32) * 1024;

  assert.equal(ascii(img, rootAt, 11), "PCE_ST HD  ");
  assert.equal(img[rootAt + 11], 0x08, "label attribute");
  assert.equal(ascii(img, rootAt + 32, 11), "HELLO   TXT");
  assert.equal(img[rootAt + 32 + 11], 0x20);
  assert.equal(le16(img, rootAt + 32 + 26), 2, "first cluster");
  assert.deepEqual(Hd.listRoot(img), [{ name: "HELLO.TXT", attr: 0x20, size: 16, cluster: 2 }]);
  assert.equal(Buffer.from(Hd.readFile(img, "HELLO.TXT")).toString("latin1"), "hello atari st\r\n");
});

test("a file larger than a cluster is chained through the FAT", function () {
  const data = new Uint8Array(5000).map(function (_, i) { return i & 255; });
  const img = Hd.create({ sizeMB: 32, files: [{ name: "A.BIN", data: new Uint8Array(10) }, { name: "BIG.BIN", data: data }] });
  const fatAt = 2 * 512 + 1024;

  // A.BIN takes cluster 2; BIG.BIN (5000 bytes, 2048 per cluster) takes 3, 4 and 5.
  assert.deepEqual([le16(img, fatAt + 4), le16(img, fatAt + 6), le16(img, fatAt + 8), le16(img, fatAt + 10)], [0xffff, 4, 5, 0xffff]);
  assert.deepEqual(Hd.readFile(img, "big.bin"), data);
  assert.deepEqual(Hd.listRoot(img).map(function (e) { return e.cluster; }), [2, 3]);
});

test("an empty file takes no cluster", function () {
  const img = Hd.create({ files: [{ name: "EMPTY", data: "" }] });

  assert.deepEqual(Hd.listRoot(img), [{ name: "EMPTY", attr: 0x20, size: 0, cluster: 0 }]);
  assert.equal(Hd.readFile(img, "EMPTY").length, 0);
});

test("read() describes the partition and its file system", function () {
  const info = Hd.read(Hd.create({ sizeMB: 16 }));

  assert.deepEqual(info, {
    totalSectors: 32768,
    partitions: [{ index: 0, id: "GEM", start: 2, size: 32766,
      bpb: { bytesPerSector: 512, sectorsPerCluster: 2, reserved: 1, fats: 2, rootEntries: 256, sectors: 32766, sectorsPerFat: 64 } }],
  });
});

test("invalid sizes are refused", function () {
  for (const sizeMB of [4, 33, 0, -1, 7.5, "32", null]) {
    assert.throws(function () { Hd.create({ sizeMB: sizeMB }); }, { code: "bad_option" }, "size " + sizeMB);
  }
});

test("invalid names, too many files and files that do not fit are refused", function () {
  assert.throws(function () { Hd.create({ files: [{ name: "TOOLONGNAME.TXT", data: "" }] }); }, { code: "bad_option" });
  assert.throws(function () { Hd.create({ files: [{ name: "A.LONG", data: "" }] }); }, { code: "bad_option" });
  assert.throws(function () { Hd.create({ files: [{ name: "SP ACE", data: "" }] }); }, { code: "bad_option" });
  assert.throws(function () { Hd.create({ label: "A LABEL TOO LONG" }); }, { code: "bad_option" });
  const many = Array.from({ length: 257 }, function (_, i) { return { name: "F" + i, data: "" }; });
  assert.throws(function () { Hd.create({ files: many }); }, { code: "bad_option", message: /Too many files/ });
  assert.throws(function () { Hd.create({ sizeMB: 5, files: [{ name: "HUGE.BIN", data: new Uint8Array(6 * MB) }] }); }, { code: "bad_option", message: /do not fit/ });
});

test("read() refuses what is not an AHDI disk", function () {
  assert.throws(function () { Hd.read(new Uint8Array(0)); }, { code: "bad_image" });
  assert.throws(function () { Hd.read(new Uint8Array(1000)); }, { code: "bad_image" });
  assert.throws(function () { Hd.read(new Uint8Array(4096)); }, { code: "bad_image", message: /No Atari/ });
  // A partition that runs past the end of the image is not listed.
  const cut = Hd.create({ sizeMB: 5 }).subarray(0, 4 * MB);
  assert.throws(function () { Hd.read(cut); }, { code: "bad_image" });
  assert.throws(function () { Hd.readFile(Hd.create({ sizeMB: 5 }), "NOPE.TXT"); }, { code: "not_found" });
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); } catch (err) { failed++; console.error("FAIL - " + t.name + "\n" + (err && err.stack ? err.stack : err)); }
}
if (failed) { console.error(failed + " test(s) failed"); process.exit(1); }
console.log("hd_image.test.js passed (" + tests.length + " tests)");
