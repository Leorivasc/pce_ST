// Builds Atari ST floppy images: a FAT12 volume, 720K, double sided, 9 sectors per
// track (the format TOS creates), optionally holding files in its root directory. It also
// reads FAT12 floppies of any geometry and adds files to them (addFiles).
(function (root) {
  "use strict";

  const SECTOR = 512, TOTAL = 1440, SPC = 2, SPF = 3, ROOT_ENTRIES = 112;
  const ROOT_START = 1 + 2 * SPF;
  const DATA_START = ROOT_START + ROOT_ENTRIES * 32 / SECTOR;
  const MAX_CLUSTERS = (TOTAL - DATA_START) / SPC;

  // "My Game v2.prg" -> { base: "MYGAMEV2", ext: "PRG" } (8.3, upper case, no spaces).
  function shortName(name) {
    const text = String(name || "").toUpperCase();
    const dot = text.lastIndexOf(".");
    const clean = function (part, max) {
      return part.replace(/[^A-Z0-9_!#$%&'()\-@^`{}~]/g, "").substring(0, max);
    };
    const base = clean(dot > 0 ? text.substring(0, dot) : text, 8) || "NONAME";
    const ext = dot > 0 ? clean(text.substring(dot + 1), 3) : "";
    return { base: base, ext: ext };
  }

  function createFloppy(options) {
    const opts = options || {};
    const img = new Uint8Array(TOTAL * SECTOR);
    const view = new DataView(img.buffer);
    const put = function (text, offset, length) {
      const padded = String(text).padEnd(length, " ").substring(0, length);
      for (let i = 0; i < length; i++) img[offset + i] = padded.charCodeAt(i) & 0x7f;
    };

    img[0] = 0xe9;
    put("PCEST  ", 3, 7);
    view.setUint16(11, SECTOR, true);
    img[13] = SPC;
    view.setUint16(14, 1, true);
    img[16] = 2;
    view.setUint16(17, ROOT_ENTRIES, true);
    view.setUint16(19, TOTAL, true);
    img[21] = 0xf9;
    view.setUint16(22, SPF, true);
    view.setUint16(24, 9, true);
    view.setUint16(26, 2, true);

    const fat = new Uint8Array(SPF * SECTOR);
    fat[0] = 0xf9; fat[1] = 0xff; fat[2] = 0xff;
    function setFat(cluster, value) {
      const o = Math.floor(cluster * 3 / 2);
      if (cluster & 1) {
        fat[o] = (fat[o] & 0x0f) | ((value << 4) & 0xf0);
        fat[o + 1] = (value >> 4) & 0xff;
      } else {
        fat[o] = value & 0xff;
        fat[o + 1] = (fat[o + 1] & 0xf0) | ((value >> 8) & 0x0f);
      }
    }

    // 1 Jan 2026, 12:00
    const DATE = ((2026 - 1980) << 9) | (1 << 5) | 1, TIME = 12 << 11;
    let nextCluster = 2;
    const clusterBytes = SPC * SECTOR;

    // Takes `count` clusters and links them into a chain; returns the first.
    function allocate(count) {
      if (nextCluster - 2 + count > MAX_CLUSTERS) throw new Error("The files do not fit on a 720K floppy");
      const first = nextCluster;
      for (let i = 0; i < count; i++) {
        const c = nextCluster++;
        setFat(c, i === count - 1 ? 0xfff : c + 1);
      }
      return first;
    }
    function writeEntry(at, base, ext, attr, cluster, size) {
      put(base, at, 8);
      put(ext, at + 8, 3);
      img[at + 11] = attr;
      view.setUint16(at + 22, TIME, true);
      view.setUint16(at + 24, DATE, true);
      view.setUint16(at + 26, cluster, true);
      view.setUint32(at + 28, size, true);
    }
    function writeClusters(first, data) {
      for (let c = first, i = 0; c !== 0xfff && c < 0xff8; c = fatChain(c), i++) {
        const chunk = data.subarray(i * clusterBytes, Math.min(data.length, (i + 1) * clusterBytes));
        img.set(chunk, (DATA_START + (c - 2) * SPC) * SECTOR);
      }
    }
    function fatChain(cluster) {
      const o = Math.floor(cluster * 3 / 2);
      const value = fat[o] | (fat[o + 1] << 8);
      return cluster & 1 ? value >> 4 : value & 0xfff;
    }

    // The files form a tree: "SUB/DIR/FILE.TXT" puts FILE.TXT in folders SUB and DIR.
    const tree = { dirs: new Map(), files: [] };
    (opts.files || []).forEach(function (file) {
      const parts = String(file.name).split(/[\\/]/).filter(Boolean);
      if (!parts.length) throw new Error("A file needs a name");
      let node = tree;
      parts.slice(0, -1).forEach(function (part) {
        const key = shortName(part);
        const id = key.ext ? key.base + "." + key.ext : key.base;
        if (!node.dirs.has(id)) node.dirs.set(id, { base: key.base, ext: key.ext, dirs: new Map(), files: [] });
        node = node.dirs.get(id);
      });
      node.files.push({ name: parts[parts.length - 1], data: file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data) });
    });

    // Short names that collide inside a folder get a ~N suffix.
    function uniqueNames(list) {
      const used = new Set();
      return list.map(function (item) {
        let base = item.base, n = 1;
        while (used.has(base + "." + item.ext)) base = item.base.substring(0, Math.max(1, 8 - String(n + 1).length - 1)) + "~" + (++n);
        used.add(base + "." + item.ext);
        return { base: base, ext: item.ext };
      });
    }

    // Writes a folder's entries. `at(i)` gives the byte offset of entry i.
    function fillDirectory(node, at, capacity) {
      const items = [];
      node.files.forEach(function (f) { const n = shortName(f.name); items.push({ base: n.base, ext: n.ext, file: f }); });
      node.dirs.forEach(function (d) { items.push({ base: d.base, ext: d.ext, dir: d }); });
      const names = uniqueNames(items);
      if (items.length > capacity) throw new Error("A folder of the floppy is full");
      return items.map(function (item, i) {
        return { slot: at(i), base: names[i].base, ext: names[i].ext, item: item };
      });
    }
    function populate(node, entries, parentCluster, selfCluster) {
      entries.forEach(function (e) {
        if (e.item.file) {
          const data = e.item.file.data;
          const clusters = Math.ceil(data.length / clusterBytes);
          const first = clusters ? allocate(clusters) : 0;
          if (clusters) writeClusters(first, data);
          writeEntry(e.slot, e.base, e.ext, 0x20, first, data.length);
        } else {
          const dir = e.item.dir;
          const count = dir.files.length + dir.dirs.size + 2;
          const first = allocate(Math.ceil(count * 32 / clusterBytes));
          const base = (DATA_START + (first - 2) * SPC) * SECTOR;
          // Entries of a folder that spans several clusters are contiguous only when its
          // clusters are: they are, because allocate() hands out consecutive clusters.
          writeEntry(base, ".", "", 0x10, first, 0);
          writeEntry(base + 32, "..", "", 0x10, selfCluster, 0);
          const sub = fillDirectory(dir, function (i) { return base + 64 + i * 32; }, Math.floor(Math.ceil(count * 32 / clusterBytes) * clusterBytes / 32) - 2);
          writeEntry(e.slot, e.base, e.ext, 0x10, first, 0);
          populate(dir, sub, selfCluster, first);
        }
      });
    }

    let rootSlot = 0;
    if (opts.label) {
      const label = shortName(opts.label);
      writeEntry(ROOT_START * SECTOR, label.base, label.ext, 0x08, 0, 0);
      rootSlot = 1;
    }
    const rootEntries = fillDirectory(tree, function (i) { return ROOT_START * SECTOR + (rootSlot + i) * 32; }, ROOT_ENTRIES - rootSlot);
    populate(tree, rootEntries, 0, 0);

    img.set(fat, 1 * SECTOR);
    img.set(fat, (1 + SPF) * SECTOR);
    return img;
  }

  // Reads the BIOS parameter block and walks every directory, checking that each
  // file's cluster chain is well formed. Works on any FAT12 floppy image (not only
  // the ones createFloppy builds).
  function verify(bytes) {
    const report = {
      valid: false, filesystemKnown: false, errors: [], warnings: [],
      checkedFiles: 0, checkedSectors: 0, files: [], label: "",
    };
    const fail = function (message) { report.errors.push(message); return report; };
    if (!bytes || bytes.length < 512 || bytes.length % 512 !== 0) return fail("Image size is not a multiple of 512 bytes");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const bps = view.getUint16(11, true), spc = bytes[13], reserved = view.getUint16(14, true);
    const fats = bytes[16], rootEntries = view.getUint16(17, true), spf = view.getUint16(22, true);
    let total = view.getUint16(19, true);
    if (!total) total = view.getUint32(32, true);
    if (bps !== 512 || !spc || (spc & (spc - 1)) || !reserved || !fats || !spf || !rootEntries) {
      return fail("No valid FAT12 boot sector");
    }
    report.filesystemKnown = true;
    if (total * bps > bytes.length) return fail("The boot sector describes more sectors than the image holds");
    if (total * bps < bytes.length) report.warnings.push("The image is larger than its file system");
    const rootStart = reserved + fats * spf;
    const dataStart = rootStart + Math.ceil(rootEntries * 32 / bps);
    const clusterCount = Math.floor((total - dataStart) / spc);
    if (clusterCount < 1 || clusterCount >= 4085) return fail("Not a FAT12 volume");
    report.checkedSectors = total;
    const fatAt = function (cluster) {
      const o = reserved * bps + Math.floor(cluster * 3 / 2);
      const value = bytes[o] | (bytes[o + 1] << 8);
      return cluster & 1 ? value >> 4 : value & 0xfff;
    };
    const clusterBytes = spc * bps;
    function chain(first, label) {
      const seen = new Set();
      let cluster = first, count = 0;
      while (cluster >= 2 && cluster < 0xff8) {
        if (cluster >= clusterCount + 2) { report.errors.push(label + ": cluster outside the volume"); return -1; }
        if (seen.has(cluster)) { report.errors.push(label + ": cluster chain loops"); return -1; }
        seen.add(cluster); count++;
        cluster = fatAt(cluster);
      }
      if (cluster < 0xff8) { report.errors.push(label + ": cluster chain ends in a free or bad cluster"); return -1; }
      return count;
    }
    function dirBytes(first, isRoot) {
      if (isRoot) return bytes.subarray(rootStart * bps, rootStart * bps + rootEntries * 32);
      const parts = [];
      const seen = new Set();
      for (let c = first; c >= 2 && c < 0xff8 && !seen.has(c) && c < clusterCount + 2; c = fatAt(c)) {
        seen.add(c);
        const o = (dataStart + (c - 2) * spc) * bps;
        parts.push(bytes.subarray(o, o + clusterBytes));
      }
      const out = new Uint8Array(parts.length * clusterBytes);
      parts.forEach(function (part, i) { out.set(part, i * clusterBytes); });
      return out;
    }
    function walk(dir, prefix, depth) {
      for (let o = 0; o + 32 <= dir.length; o += 32) {
        if (dir[o] === 0) break;
        if (dir[o] === 0xe5) continue;
        const attr = dir[o + 11];
        const dv = new DataView(dir.buffer, dir.byteOffset + o, 32);
        const text = function (a, b) { return String.fromCharCode.apply(null, Array.from(dir.subarray(o + a, o + b))).trim(); };
        const base = text(0, 8), ext = text(8, 11);
        const name = ext ? base + "." + ext : base;
        if (attr & 0x08) { if (!prefix) report.label = name; continue; }
        if (base === "." || base === "..") continue;
        const first = dv.getUint16(26, true), size = dv.getUint32(28, true);
        const path = prefix + name;
        if (attr & 0x10) {
          if (depth > 8) { report.errors.push(path + ": folders nested too deeply"); continue; }
          if (chain(first, path) > 0) walk(dirBytes(first, false), path + "/", depth + 1);
          continue;
        }
        report.checkedFiles++;
        report.files.push({ path: path, size: size });
        const clusters = size ? chain(first, path) : 0;
        if (clusters >= 0 && Math.ceil(size / clusterBytes) !== clusters) {
          report.errors.push(path + ": size does not match its cluster chain");
        }
      }
    }
    walk(dirBytes(0, true), "", 0);
    report.valid = report.errors.length === 0;
    return report;
  }

  // ---- reading ----

  // Opens a FAT12 volume for reading. Returns null when the image is not one.
  // volume.list(cluster) lists a directory (0 = the root): [{name, isDir, size,
  // cluster, attr}], without the volume label and the "." and ".." entries;
  // volume.read(entry) returns a file's bytes.
  function openVolume(bytes) {
    if (!bytes || bytes.length < 512) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const bps = view.getUint16(11, true), spc = bytes[13], reserved = view.getUint16(14, true);
    const fats = bytes[16], rootEntries = view.getUint16(17, true), spf = view.getUint16(22, true);
    let total = view.getUint16(19, true);
    if (!total) total = view.getUint32(32, true);
    if (bps !== 512 || !spc || (spc & (spc - 1)) || !reserved || !fats || !spf || !rootEntries) return null;
    if (total * bps > bytes.length) return null;
    const rootStart = reserved + fats * spf;
    const dataStart = rootStart + Math.ceil(rootEntries * 32 / bps);
    const clusterCount = Math.floor((total - dataStart) / spc);
    if (clusterCount < 1 || clusterCount >= 4085) return null;
    const clusterBytes = spc * bps;
    const fatAt = function (cluster) {
      const o = reserved * bps + Math.floor(cluster * 3 / 2);
      const value = bytes[o] | (bytes[o + 1] << 8);
      return cluster & 1 ? value >> 4 : value & 0xfff;
    };
    // The clusters of a chain; stops at a loop or an invalid cluster.
    const chain = function (first) {
      const out = [];
      const seen = new Set();
      for (let c = first; c >= 2 && c < 0xff8 && c < clusterCount + 2 && !seen.has(c); c = fatAt(c)) {
        seen.add(c);
        out.push(c);
      }
      return out;
    };
    const readClusters = function (clusters, limit) {
      const out = new Uint8Array(Math.min(limit, clusters.length * clusterBytes));
      clusters.forEach(function (c, i) {
        const o = (dataStart + (c - 2) * spc) * bps;
        const part = bytes.subarray(o, o + clusterBytes);
        if (i * clusterBytes < out.length) out.set(part.subarray(0, out.length - i * clusterBytes), i * clusterBytes);
      });
      return out;
    };
    const dirBytes = function (cluster) {
      if (!cluster) return bytes.subarray(rootStart * bps, rootStart * bps + rootEntries * 32);
      return readClusters(chain(cluster), Infinity);
    };
    const text = function (dir, o, a, b) {
      return String.fromCharCode.apply(null, Array.from(dir.subarray(o + a, o + b))).trim();
    };
    const volume = { label: "", clusterBytes: clusterBytes };
    volume.list = function (cluster) {
      const dir = dirBytes(cluster || 0);
      const out = [];
      for (let o = 0; o + 32 <= dir.length; o += 32) {
        if (dir[o] === 0) break;
        if (dir[o] === 0xe5) continue;
        const attr = dir[o + 11];
        const base = text(dir, o, 0, 8), ext = text(dir, o, 8, 11);
        const name = ext ? base + "." + ext : base;
        if (attr & 0x08) { if (!cluster) volume.label = name; continue; }
        if (base === "." || base === "..") continue;
        const dv = new DataView(dir.buffer, dir.byteOffset + o, 32);
        out.push({ name: name, isDir: !!(attr & 0x10), attr: attr, cluster: dv.getUint16(26, true), size: dv.getUint32(28, true) });
      }
      return out;
    };
    volume.read = function (entry) {
      if (entry.isDir) throw new Error(entry.name + " is a folder");
      if (!entry.size) return new Uint8Array(0);
      return readClusters(chain(entry.cluster), entry.size);
    };
    volume.list(0);   // fills in the label
    return volume;
  }

  // ---- writing into an existing floppy ----

  function writeError(code, message, extra) {
    const err = new Error(message);
    err.code = code;
    if (extra) Object.keys(extra).forEach(function (k) { err[k] = extra[k]; });
    return err;
  }

  // Adds files (and the folders in their paths) to a FAT12 floppy image of any geometry:
  // the boot sector says where everything is. `files` is [{ name, data }]; a name like
  // "GAME/DATA/MAP.DAT" puts MAP.DAT in folder DATA inside folder GAME, creating the folders
  // that do not exist and entering the ones that do. Names become 8.3; two new names that
  // shorten to the same 8.3 name get a ~N suffix.
  //
  // options: folder - the cluster of the folder to add to (0 = the root, the default);
  //          replace - a file that already exists is replaced (otherwise the call fails
  //                    with code "exists" and err.conflicts lists the paths);
  //          date - the time stamp of the new entries (a Date; now by default).
  //
  // The image passed in is never changed: the result is { bytes, added, replaced } with a
  // new image and the paths (in 8.3 form, relative to the folder) written and replaced.
  // Errors carry a code: not_fat, bad_folder, bad_name, name_clash, exists, dir_full,
  // no_space. On an error nothing is returned, so a half-written image cannot happen.
  function addFiles(bytes, files, options) {
    const opts = options || {};
    const img = new Uint8Array(bytes || 0);
    if (img.length < 512) throw writeError("not_fat", "Not a FAT12 floppy image");
    const view = new DataView(img.buffer);
    const bps = view.getUint16(11, true), spc = img[13], reserved = view.getUint16(14, true);
    const fats = img[16], rootEntries = view.getUint16(17, true), spf = view.getUint16(22, true);
    let total = view.getUint16(19, true);
    if (!total) total = view.getUint32(32, true);
    if (bps !== 512 || !spc || (spc & (spc - 1)) || !reserved || !fats || !spf || !rootEntries || total * bps > img.length) {
      throw writeError("not_fat", "Not a FAT12 floppy image");
    }
    const rootStart = reserved + fats * spf;
    const dataStart = rootStart + Math.ceil(rootEntries * 32 / bps);
    const clusterCount = Math.floor((total - dataStart) / spc);
    if (clusterCount < 1 || clusterCount >= 4085) throw writeError("not_fat", "Not a FAT12 floppy image");
    const clusterBytes = spc * bps;
    const fatStart = reserved * bps;
    const lastCluster = clusterCount + 1;

    const fatGet = function (c) {
      const o = fatStart + Math.floor(c * 3 / 2);
      const v = img[o] | (img[o + 1] << 8);
      return c & 1 ? v >> 4 : v & 0xfff;
    };
    const fatSet = function (c, value) {
      const o = fatStart + Math.floor(c * 3 / 2);
      if (c & 1) {
        img[o] = (img[o] & 0x0f) | ((value << 4) & 0xf0);
        img[o + 1] = (value >> 4) & 0xff;
      } else {
        img[o] = value & 0xff;
        img[o + 1] = (img[o + 1] & 0xf0) | ((value >> 8) & 0x0f);
      }
    };
    const clusterOffset = function (c) { return (dataStart + (c - 2) * spc) * bps; };
    const chain = function (first) {
      const out = [], seen = new Set();
      for (let c = first; c >= 2 && c <= lastCluster && !seen.has(c); c = fatGet(c)) { seen.add(c); out.push(c); }
      return out;
    };
    let freeCount = 0;
    for (let c = 2; c <= lastCluster; c++) if (fatGet(c) === 0) freeCount++;
    const freeAtStart = freeCount;
    let searchFrom = 2;
    // Takes `count` free clusters (lowest first, as TOS does) and links them into a chain.
    function allocate(count) {
      if (count > freeCount) {
        throw writeError("no_space", "The files do not fit on this floppy (" + Math.floor(freeAtStart * clusterBytes / 1024) + " KB free)");
      }
      const taken = [];
      for (let c = searchFrom; taken.length < count; c++) if (fatGet(c) === 0) taken.push(c);
      taken.forEach(function (c, i) { fatSet(c, i === count - 1 ? 0xfff : taken[i + 1]); });
      freeCount -= count;
      searchFrom = taken[taken.length - 1] + 1;
      return taken;
    }
    function release(first) {
      chain(first).forEach(function (c) { fatSet(c, 0); freeCount++; });
      searchFrom = 2;
    }

    const when = opts.date instanceof Date ? opts.date : new Date();
    const year = Math.min(Math.max(when.getFullYear(), 1980), 2107);
    const DATE = ((year - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
    const TIME = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
    const put = function (text, offset, length) {
      const padded = String(text).padEnd(length, " ").substring(0, length);
      for (let i = 0; i < length; i++) img[offset + i] = padded.charCodeAt(i) & 0x7f;
    };
    function writeEntry(at, base, ext, attr, cluster, size) {
      img.fill(0, at, at + 32);
      put(base, at, 8);
      put(ext, at + 8, 3);
      img[at + 11] = attr;
      view.setUint16(at + 22, TIME, true);
      view.setUint16(at + 24, DATE, true);
      view.setUint16(at + 26, cluster, true);
      view.setUint32(at + 28, size, true);
    }

    // A folder: the byte offsets of its entry slots; a subfolder grows by a cluster when full.
    function openDir(cluster) {
      const dir = { cluster: cluster, slots: [] };
      if (!cluster) {
        for (let i = 0; i < rootEntries; i++) dir.slots.push(rootStart * bps + i * 32);
      } else {
        chain(cluster).forEach(function (c) {
          for (let i = 0; i < clusterBytes; i += 32) dir.slots.push(clusterOffset(c) + i);
        });
      }
      return dir;
    }
    const nameAt = function (at) {
      return String.fromCharCode.apply(null, Array.from(img.subarray(at, at + 11)));
    };
    // The live entries of a folder by their 11-byte name (no label, no long-name parts).
    function entriesOf(dir) {
      const out = new Map();
      for (let i = 0; i < dir.slots.length; i++) {
        const at = dir.slots[i];
        if (img[at] === 0) break;
        if (img[at] === 0xe5 || (img[at + 11] & 0x08)) continue;
        out.set(nameAt(at), { at: at, attr: img[at + 11], cluster: view.getUint16(at + 26, true) });
      }
      return out;
    }
    function freeSlot(dir) {
      for (let i = 0; i < dir.slots.length; i++) {
        const at = dir.slots[i];
        if (img[at] === 0 || img[at] === 0xe5) return at;
      }
      if (!dir.cluster) throw writeError("dir_full", "The root folder of the floppy is full");
      const added = allocate(1)[0];
      const clusters = chain(dir.cluster);
      fatSet(clusters[clusters.length - 1], added);
      img.fill(0, clusterOffset(added), clusterOffset(added) + clusterBytes);
      const first = dir.slots.length;
      for (let i = 0; i < clusterBytes; i += 32) dir.slots.push(clusterOffset(added) + i);
      return dir.slots[first];
    }

    const target = opts.folder ? opts.folder | 0 : 0;
    if (target) {
      // A folder's first entry is "." pointing at the folder itself.
      const at = clusterOffset(target);
      if (target < 2 || target > lastCluster || nameAt(at) !== ".          " ||
          !(img[at + 11] & 0x10) || view.getUint16(at + 26, true) !== target) {
        throw writeError("bad_folder", "That folder is not on this floppy any more");
      }
    }

    // The files as a tree, as createFloppy builds it.
    const tree = { dirs: new Map(), files: [] };
    (files || []).forEach(function (file) {
      const parts = String(file && file.name || "").split(/[\\/]/).filter(Boolean);
      if (!parts.length) throw writeError("bad_name", "A file needs a name");
      let node = tree;
      parts.slice(0, -1).forEach(function (part) {
        const key = shortName(part);
        const id = key.base.padEnd(8, " ") + key.ext.padEnd(3, " ");
        if (!node.dirs.has(id)) node.dirs.set(id, { base: key.base, ext: key.ext, dirs: new Map(), files: [] });
        node = node.dirs.get(id);
      });
      const data = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data || 0);
      node.files.push({ name: parts[parts.length - 1], data: data });
    });

    const added = [], replaced = [], conflicts = [];
    const shown = function (base, ext) { return ext ? base + "." + ext : base; };

    function fill(node, dirCluster, prefix) {
      const dir = openDir(dirCluster);
      const existing = entriesOf(dir);
      const claimed = new Set();
      const keyOf = function (base, ext) { return base.padEnd(8, " ") + ext.padEnd(3, " "); };
      // Folders first: they merge with a folder of the same name.
      node.dirs.forEach(function (sub, key) {
        claimed.add(key);
        const label = prefix + shown(sub.base, sub.ext);
        const old = existing.get(key);
        let cluster;
        if (old) {
          if (!(old.attr & 0x10)) throw writeError("name_clash", label + " is a file on the floppy, not a folder");
          cluster = old.cluster;
        } else {
          cluster = allocate(1)[0];
          const at = clusterOffset(cluster);
          img.fill(0, at, at + clusterBytes);
          writeEntry(at, ".", "", 0x10, cluster, 0);
          writeEntry(at + 32, "..", "", 0x10, dirCluster, 0);
          writeEntry(freeSlot(dir), sub.base, sub.ext, 0x10, cluster, 0);
        }
        fill(sub, cluster, label + "/");
      });
      node.files.forEach(function (file) {
        const name = shortName(file.name);
        let base = name.base, n = 1;
        // Two new names that shorten alike: the later ones get ~2, ~3, ...
        while (claimed.has(keyOf(base, name.ext)) ||
               (n > 1 && existing.has(keyOf(base, name.ext)))) {
          n++;
          base = name.base.substring(0, Math.max(1, 8 - String(n).length - 1)) + "~" + n;
        }
        const key = keyOf(base, name.ext);
        claimed.add(key);
        const label = prefix + shown(base, name.ext);
        const old = existing.get(key);
        let at;
        if (old) {
          if (old.attr & 0x10) throw writeError("name_clash", label + " is a folder on the floppy, not a file");
          if (!opts.replace) { conflicts.push(label); return; }
          if (old.cluster) release(old.cluster);
          at = old.at;
          replaced.push(label);
        } else {
          at = freeSlot(dir);
        }
        const count = Math.ceil(file.data.length / clusterBytes);
        const clusters = count ? allocate(count) : [];
        clusters.forEach(function (c, i) {
          const o = clusterOffset(c);
          img.fill(0, o, o + clusterBytes);
          img.set(file.data.subarray(i * clusterBytes, Math.min(file.data.length, (i + 1) * clusterBytes)), o);
        });
        writeEntry(at, base, name.ext, 0x20, clusters.length ? clusters[0] : 0, file.data.length);
        added.push(label);
      });
    }
    fill(tree, target, "");
    if (conflicts.length) {
      throw writeError("exists", conflicts.length + " file" + (conflicts.length === 1 ? "" : "s") + " already on the floppy: " + conflicts.join(", "), { conflicts: conflicts });
    }
    // Every FAT copy gets the first one.
    for (let f = 1; f < fats; f++) img.copyWithin(fatStart + f * spf * bps, fatStart, fatStart + spf * bps);
    return { bytes: img, added: added, replaced: replaced };
  }

  // ---- MSA (Magic Shadow Archiver) images ----

  // Returns the raw .st bytes of an .msa image (tracks are optionally RLE-compressed).
  function decodeMsa(bytes) {
    if (!bytes || bytes.length < 10 || bytes[0] !== 0x0e || bytes[1] !== 0x0f) throw new Error("Not an MSA image");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const spt = view.getUint16(2, false), sides = view.getUint16(4, false) + 1;
    const first = view.getUint16(6, false), last = view.getUint16(8, false);
    if (!spt || spt > 36 || sides > 2 || last < first || last > 100) throw new Error("Invalid MSA header");
    const trackBytes = spt * 512;
    const out = new Uint8Array((last + 1) * sides * trackBytes);
    let pos = 10;
    for (let track = first; track <= last; track++) {
      for (let side = 0; side < sides; side++) {
        if (pos + 2 > bytes.length) throw new Error("The MSA image is truncated");
        const length = view.getUint16(pos, false);
        pos += 2;
        if (pos + length > bytes.length) throw new Error("The MSA image is truncated");
        const dest = (track * sides + side) * trackBytes;
        if (length === trackBytes) {
          out.set(bytes.subarray(pos, pos + length), dest);
        } else {
          let i = pos, o = 0;
          const end = pos + length;
          while (i < end) {
            const b = bytes[i++];
            if (b === 0xe5 && i + 3 <= end) {
              const value = bytes[i], count = (bytes[i + 1] << 8) | bytes[i + 2];
              i += 3;
              if (o + count > trackBytes) throw new Error("Corrupt MSA track");
              out.fill(value, dest + o, dest + o + count);
              o += count;
            } else {
              if (o >= trackBytes) throw new Error("Corrupt MSA track");
              out[dest + o++] = b;
            }
          }
          if (o !== trackBytes) throw new Error("Corrupt MSA track");
        }
        pos += length;
      }
    }
    return out;
  }

  // Normalizes a file the user supplies to a floppy format the library stores:
  // .msa becomes a raw .st; .st and .prg are returned as they are.
  function toLibraryFile(name, bytes) {
    if (/\.msa$/i.test(name)) return { name: name.replace(/\.msa$/i, ".st"), bytes: decodeMsa(bytes) };
    return { name: name, bytes: bytes };
  }

  root.PCE_STImage = { createFloppy: createFloppy, addFiles: addFiles, shortName: shortName, verify: verify, openVolume: openVolume, decodeMsa: decodeMsa, toLibraryFile: toLibraryFile, SIZE: TOTAL * SECTOR };
  if (typeof module !== "undefined" && module.exports) module.exports = root.PCE_STImage;
})(typeof window !== "undefined" ? window : this);
