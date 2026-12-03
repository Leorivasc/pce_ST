/* global module */
// ACSI hard-disk images (raw, 512-byte sectors) in the Atari (AHDI) layout.
//
// create() builds a blank, formatted disk: an AHDI root sector (physical sector 0) with one
// partition from sector 2 to the end, holding a GEMDOS FAT16 file system. A partition under
// 16 MB is "GEM" with 512-byte logical sectors; a bigger one is "BGM" and its logical
// sectors grow (1024, 2048, ...) so that it stays below 16384 clusters of 2 logical sectors,
// the conservative limit that every TOS version and EmuTOS accept. read() and listRoot()
// read such a layout back (the library and the tests use them).
//
// Layout (all multi-byte values of the root sector are big-endian, those of the GEMDOS boot
// sector little-endian):
//   root sector  0x1C2 hd_siz (total sectors), 0x1C6 four 12-byte entries:
//                flag (bit 0 = exists), id (3 ASCII), start, size (in 512-byte sectors)
//   boot sector  0x0B bytes/sector, 0x0D sectors/cluster, 0x0E reserved, 0x10 FATs,
//                0x11 root entries, 0x13 sectors, 0x15 media, 0x16 sectors/FAT
(function (root) {
  "use strict";

  var SECTOR = 512;
  var MIN_MB = 5, MAX_MB = 32, DEFAULT_MB = 32;
  var PART_START = 2;               // sector 1 is left free (where a bad sector list would go)
  var MAX_LOGICAL = 32767;          // logical sectors per partition: a signed 16-bit BPB field,
                                    // and with 2 sectors per cluster, under 16384 clusters
  var ROOT_ENTRIES = 256;
  var SPC = 2;

  function fail(code, message) { var e = new Error(message); e.code = code; return e; }

  // The file system's geometry for a disk of `sizeMB` megabytes.
  function geometry(sizeMB) {
    var total = sizeMB * 2048;
    var space = total - PART_START;
    var factor = 1;
    while (space / factor > MAX_LOGICAL) factor *= 2;
    var bps = SECTOR * factor;
    var logical = Math.floor(space / factor);
    var rootSectors = ROOT_ENTRIES * 32 / bps;
    var spf = 1, clusters = 0;
    for (;;) {
      clusters = Math.floor((logical - 1 - 2 * spf - rootSectors) / SPC);
      var needed = Math.ceil((clusters + 2) * 2 / bps);
      if (needed <= spf) break;
      spf = needed;
    }
    return {
      totalSectors: total,
      partition: { id: bps > SECTOR ? "BGM" : "GEM", start: PART_START, size: logical * factor },
      bpb: { bytesPerSector: bps, sectorsPerCluster: SPC, reserved: 1, fats: 2, rootEntries: ROOT_ENTRIES, sectors: logical, sectorsPerFat: spf },
      clusters: clusters,
    };
  }

  // "HELLO.TXT" -> 11 bytes "HELLO   TXT". Only plain 8.3 names in capitals.
  function shortName(name, isLabel) {
    var text = String(name).toUpperCase();
    if (isLabel) {
      if (!/^[A-Z0-9 _-]{1,11}$/.test(text)) throw fail("bad_option", "Invalid volume label: " + name);
      return (text + "           ").slice(0, 11);
    }
    var m = /^([A-Z0-9_-]{1,8})(?:\.([A-Z0-9_-]{1,3}))?$/.exec(text);
    if (!m) throw fail("bad_option", "Invalid file name (8.3 expected): " + name);
    return (m[1] + "        ").slice(0, 8) + ((m[2] || "") + "   ").slice(0, 3);
  }

  function putAscii(bytes, at, text) { for (var i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i); }
  function be32(bytes, at, v) { bytes[at] = v >>> 24; bytes[at + 1] = (v >>> 16) & 255; bytes[at + 2] = (v >>> 8) & 255; bytes[at + 3] = v & 255; }
  function le16(bytes, at, v) { bytes[at] = v & 255; bytes[at + 1] = (v >>> 8) & 255; }
  function le32(bytes, at, v) { le16(bytes, at, v & 0xffff); le16(bytes, at + 2, v >>> 16); }
  function rbe32(bytes, at) { return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0; }
  function rle16(bytes, at) { return bytes[at] | (bytes[at + 1] << 8); }
  function rle32(bytes, at) { return (rle16(bytes, at) + rle16(bytes, at + 2) * 65536) >>> 0; }

  // options: { sizeMB (5-32, default 32), label, files: [{ name, data (Uint8Array or string) }] }
  // Files go in the root directory. Returns a Uint8Array of sizeMB * 1 MiB.
  function create(options) {
    var o = options || {};
    var sizeMB = o.sizeMB === undefined ? DEFAULT_MB : o.sizeMB;
    if (typeof sizeMB !== "number" || !Number.isInteger(sizeMB) || sizeMB < MIN_MB || sizeMB > MAX_MB) {
      throw fail("bad_option", "The size must be a whole number of megabytes from " + MIN_MB + " to " + MAX_MB + ".");
    }
    var g = geometry(sizeMB);
    var bpb = g.bpb, bps = bpb.bytesPerSector;
    var bytes = new Uint8Array(g.totalSectors * SECTOR);

    // AHDI root sector.
    be32(bytes, 0x1c2, g.totalSectors);
    bytes[0x1c6] = 0x01;
    putAscii(bytes, 0x1c7, g.partition.id);
    be32(bytes, 0x1ca, g.partition.start);
    be32(bytes, 0x1ce, g.partition.size);

    // GEMDOS boot sector of the partition (not bootable: its checksum is not 0x1234).
    var base = g.partition.start * SECTOR;
    putAscii(bytes, base + 2, "PCEST ");
    le16(bytes, base + 0x0b, bps);
    bytes[base + 0x0d] = bpb.sectorsPerCluster;
    le16(bytes, base + 0x0e, bpb.reserved);
    bytes[base + 0x10] = bpb.fats;
    le16(bytes, base + 0x11, bpb.rootEntries);
    le16(bytes, base + 0x13, bpb.sectors);
    bytes[base + 0x15] = 0xf8;
    le16(bytes, base + 0x16, bpb.sectorsPerFat);

    var fat = new Uint8Array(bpb.sectorsPerFat * bps);
    le16(fat, 0, 0xfff8); le16(fat, 2, 0xffff);
    var rootAt = base + (bpb.reserved + bpb.fats * bpb.sectorsPerFat) * bps;
    var dataAt = rootAt + bpb.rootEntries * 32;
    var clusterBytes = bpb.sectorsPerCluster * bps;
    var entry = 0, next = 2;

    function dirEntry(name11, attr, cluster, size) {
      var at = rootAt + entry * 32;
      putAscii(bytes, at, name11);
      bytes[at + 11] = attr;
      le16(bytes, at + 22, 0x6000);                       // 12:00
      le16(bytes, at + 24, (46 << 9) | (1 << 5) | 1);     // 1 Jan 2026
      le16(bytes, at + 26, cluster);
      le32(bytes, at + 28, size);
      entry++;
    }

    if (o.label) dirEntry(shortName(o.label, true), 0x08, 0, 0);
    var files = o.files || [];
    if (files.length + entry > bpb.rootEntries) throw fail("bad_option", "Too many files for the root directory.");
    files.forEach(function (f) {
      var name11 = shortName(f.name, false);
      var data = typeof f.data === "string" ? Uint8Array.from(f.data, function (c) { return c.charCodeAt(0) & 255; }) : new Uint8Array(f.data || []);
      var count = Math.ceil(data.length / clusterBytes);
      if (next + count - 2 > g.clusters) throw fail("bad_option", "The files do not fit on the disk.");
      var first = count ? next : 0;
      for (var i = 0; i < count; i++) {
        var c = next++;
        le16(fat, c * 2, i === count - 1 ? 0xffff : c + 1);
        bytes.set(data.subarray(i * clusterBytes, (i + 1) * clusterBytes), dataAt + (c - 2) * clusterBytes);
      }
      dirEntry(name11, 0x20, first, data.length);
    });

    for (var k = 0; k < bpb.fats; k++) bytes.set(fat, base + (bpb.reserved + k * bpb.sectorsPerFat) * bps);
    return bytes;
  }

  // Reads the AHDI root sector and each partition's boot sector.
  // Returns { totalSectors, partitions: [{ index, id, start, size, bpb }] }.
  function read(bytes) {
    if (!bytes || bytes.length < SECTOR * 2 || bytes.length % SECTOR !== 0) {
      throw fail("bad_image", "Not a hard-disk image (its size is not a multiple of 512 bytes).");
    }
    var partitions = [];
    for (var i = 0; i < 4; i++) {
      var at = 0x1c6 + i * 12;
      if (!(bytes[at] & 1)) continue;
      var id = String.fromCharCode(bytes[at + 1], bytes[at + 2], bytes[at + 3]);
      var start = rbe32(bytes, at + 4), size = rbe32(bytes, at + 8);
      if (!/^(GEM|BGM)$/.test(id) || start === 0 || (start + size) * SECTOR > bytes.length) continue;
      var b = start * SECTOR;
      partitions.push({
        index: i, id: id, start: start, size: size,
        bpb: {
          bytesPerSector: rle16(bytes, b + 0x0b), sectorsPerCluster: bytes[b + 0x0d], reserved: rle16(bytes, b + 0x0e),
          fats: bytes[b + 0x10], rootEntries: rle16(bytes, b + 0x11), sectors: rle16(bytes, b + 0x13), sectorsPerFat: rle16(bytes, b + 0x16),
        },
      });
    }
    if (!partitions.length) throw fail("bad_image", "No Atari (AHDI) partition was found.");
    return { totalSectors: bytes.length / SECTOR, partitions: partitions };
  }

  function partitionAt(bytes, number) {
    var p = read(bytes).partitions[number || 0];
    if (!p) throw fail("bad_image", "The disk has no partition " + (number || 0) + ".");
    var bpb = p.bpb, base = p.start * SECTOR;
    var rootAt = base + (bpb.reserved + bpb.fats * bpb.sectorsPerFat) * bpb.bytesPerSector;
    return { p: p, base: base, rootAt: rootAt, dataAt: rootAt + bpb.rootEntries * 32, clusterBytes: bpb.sectorsPerCluster * bpb.bytesPerSector };
  }

  // Root directory of partition `number` (0 = the first): [{ name, attr, size, cluster }],
  // without the volume label and deleted entries.
  function listRoot(bytes, number) {
    var part = partitionAt(bytes, number);
    var out = [];
    for (var i = 0; i < part.p.bpb.rootEntries; i++) {
      var at = part.rootAt + i * 32;
      if (bytes[at] === 0) break;
      if (bytes[at] === 0xe5 || (bytes[at + 11] & 0x08)) continue;
      var base = String.fromCharCode.apply(null, bytes.subarray(at, at + 8)).replace(/ +$/, "");
      var ext = String.fromCharCode.apply(null, bytes.subarray(at + 8, at + 11)).replace(/ +$/, "");
      out.push({ name: ext ? base + "." + ext : base, attr: bytes[at + 11], size: rle32(bytes, at + 28), cluster: rle16(bytes, at + 26) });
    }
    return out;
  }

  // Contents of a file in the root directory of partition `number`, following its FAT chain.
  function readFile(bytes, name, number) {
    var part = partitionAt(bytes, number);
    var entry = listRoot(bytes, number).filter(function (e) { return e.name === String(name).toUpperCase(); })[0];
    if (!entry || (entry.attr & 0x10)) throw fail("not_found", "No such file: " + name);
    var out = new Uint8Array(entry.size), done = 0, c = entry.cluster;
    var fatAt = part.base + part.p.bpb.reserved * part.p.bpb.bytesPerSector;
    while (done < entry.size) {
      if (c < 2 || c >= 0xfff0) throw fail("bad_image", "Broken cluster chain in " + name);
      var n = Math.min(part.clusterBytes, entry.size - done);
      out.set(bytes.subarray(part.dataAt + (c - 2) * part.clusterBytes, part.dataAt + (c - 2) * part.clusterBytes + n), done);
      done += n;
      c = rle16(bytes, fatAt + c * 2);
    }
    return out;
  }

  root.PCE_STHardDisk = {
    SECTOR: SECTOR, MIN_MB: MIN_MB, MAX_MB: MAX_MB, DEFAULT_MB: DEFAULT_MB,
    geometry: geometry, create: create, read: read, listRoot: listRoot, readFile: readFile,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = root.PCE_STHardDisk;
})(typeof self !== "undefined" ? self : this);
