// The user's ACSI hard-disk images, kept in IndexedDB so they survive reloads. Unlike the
// floppy library there are no revisions, folders or trash: one copy per disk, overwritten
// when the guest changes it. It also remembers which disk is in C: (unit 0) and D: (unit 1).
//
// A disk is { id, name, size, savedAt, bytes }. Names are unique ("Name (2).img" when taken).
// Mount rules (TOS letters the hard disks it finds in order, so a disk in D: alone would show
// as C:): D: can only be filled while C: holds a disk, C: cannot be emptied while D: holds
// one, and one disk cannot be in both units.
//
// Without IndexedDB (or with { memory: true }) everything lives in memory for the session.
(function (root) {
  "use strict";

  const DB_NAME = "pce_st_hd_library";
  const DB_VERSION = 1;
  const DISKS = "disks";
  const STATE = "state";
  const MAX_BYTES = 32 * 1024 * 1024;
  const MIN_BYTES = 1024;

  function fail(code, message) { const e = new Error(message); e.code = code; return e; }

  function toBytes(data) {
    if (data instanceof Uint8Array) return new Uint8Array(data);
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    if (Array.isArray(data)) return Uint8Array.from(data);
    return null;
  }

  function checkImage(bytes) {
    if (!bytes || bytes.length % 512 !== 0 || bytes.length < MIN_BYTES || bytes.length > MAX_BYTES) {
      throw fail("bad_image", "A hard-disk image is a multiple of 512 bytes, up to 32 MB.");
    }
  }

  function cleanName(name) {
    const value = String(name || "").trim();
    if (!value) throw fail("bad_name", "A hard disk needs a name.");
    return value;
  }

  // "Disk.img" -> "Disk (2).img", "Disk (3).img", ... until it is free.
  function uniqueName(name, taken) {
    if (!taken.has(name)) return name;
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
    for (let n = 2; ; n++) {
      const candidate = base + " (" + n + ")" + ext;
      if (!taken.has(candidate)) return candidate;
    }
  }

  function create(options) {
    const opts = options || {};
    const now = typeof opts.now === "function" ? opts.now : Date.now;
    const memory = { disks: new Map(), mounts: [null, null] };
    let db = null;
    let initPromise = null;
    let nextId = 1;

    function init() {
      if (initPromise) return initPromise;
      initPromise = new Promise(function (resolve) {
        if (opts.memory || !root.indexedDB) { resolve(); return; }
        let request;
        try { request = root.indexedDB.open(DB_NAME, DB_VERSION); } catch (err) { resolve(); return; }
        request.onupgradeneeded = function (event) {
          const database = event.target.result;
          if (!database.objectStoreNames.contains(DISKS)) database.createObjectStore(DISKS, { keyPath: "id" });
          if (!database.objectStoreNames.contains(STATE)) database.createObjectStore(STATE, { keyPath: "key" });
        };
        request.onsuccess = function (event) { db = event.target.result; resolve(); };
        request.onerror = function () { console.error("Hard-disk library IndexedDB init failed:", request.error); resolve(); };
      });
      return initPromise;
    }

    function run(storeName, mode, action) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction(storeName, mode);
        const request = action(tx.objectStore(storeName));
        tx.oncomplete = function () { resolve(request ? request.result : undefined); };
        tx.onerror = tx.onabort = function () { reject(tx.error || new Error("Hard-disk library transaction failed")); };
      });
    }

    function allRecords() {
      if (!db) return Promise.resolve(Array.from(memory.disks.values()));
      return run(DISKS, "readonly", function (s) { return s.getAll(); });
    }
    function getRecord(id) {
      if (!db) return Promise.resolve(memory.disks.get(id) || null);
      return run(DISKS, "readonly", function (s) { return s.get(id); }).then(function (r) { return r || null; });
    }
    function putRecord(record) {
      if (!db) { memory.disks.set(record.id, record); return Promise.resolve(); }
      return run(DISKS, "readwrite", function (s) { return s.put(record); });
    }
    function deleteRecord(id) {
      if (!db) { memory.disks.delete(id); return Promise.resolve(); }
      return run(DISKS, "readwrite", function (s) { return s.delete(id); });
    }
    function readMounts() {
      if (!db) return Promise.resolve(memory.mounts.slice());
      return run(STATE, "readonly", function (s) { return s.get("mounts"); }).then(function (r) { return r ? r.units.slice() : [null, null]; });
    }
    function writeMounts(units) {
      if (!db) { memory.mounts = units.slice(); return Promise.resolve(); }
      return run(STATE, "readwrite", function (s) { return s.put({ key: "mounts", units: units.slice() }); });
    }

    function meta(r) { return { id: r.id, name: r.name, size: r.size, savedAt: r.savedAt }; }

    function newId() { return "hd-" + now().toString(36) + "-" + (nextId++).toString(36) + "-" + Math.random().toString(36).slice(2, 8); }

    function requireRecord(id) {
      return getRecord(id).then(function (r) {
        if (!r) throw fail("not_found", "No such hard disk.");
        return r;
      });
    }

    const api = {
      init: init,
      MAX_BYTES: MAX_BYTES,

      // Disks without their bytes, by name.
      list: function () {
        return init().then(allRecords).then(function (records) {
          return records.map(meta).sort(function (a, b) { return a.name.localeCompare(b.name); });
        });
      },
      // { id, name, size, savedAt, bytes } or null.
      get: function (id) {
        return init().then(function () { return getRecord(id); }).then(function (r) {
          return r ? { id: r.id, name: r.name, size: r.size, savedAt: r.savedAt, bytes: new Uint8Array(r.bytes) } : null;
        });
      },
      // Adds an image; returns its metadata (the name may get a " (2)" suffix).
      add: function (name, data) {
        let bytes, wanted;
        try { bytes = toBytes(data); checkImage(bytes); wanted = cleanName(name); } catch (err) { return Promise.reject(err); }
        return init().then(allRecords).then(function (records) {
          const record = { id: newId(), name: uniqueName(wanted, new Set(records.map(function (r) { return r.name; }))), size: bytes.length, savedAt: now(), bytes: bytes };
          return putRecord(record).then(function () { return meta(record); });
        });
      },
      // Replaces a disk's contents (the guest changed it). There is no history.
      save: function (id, data) {
        let bytes;
        try { bytes = toBytes(data); checkImage(bytes); } catch (err) { return Promise.reject(err); }
        return init().then(function () { return requireRecord(id); }).then(function (r) {
          const record = { id: r.id, name: r.name, size: bytes.length, savedAt: now(), bytes: bytes };
          return putRecord(record).then(function () { return meta(record); });
        });
      },
      rename: function (id, name) {
        let wanted;
        try { wanted = cleanName(name); } catch (err) { return Promise.reject(err); }
        return init().then(function () { return Promise.all([requireRecord(id), allRecords()]); }).then(function (both) {
          const r = both[0];
          const taken = new Set(both[1].filter(function (o) { return o.id !== id; }).map(function (o) { return o.name; }));
          const record = { id: r.id, name: uniqueName(wanted, taken), size: r.size, savedAt: r.savedAt, bytes: r.bytes };
          return putRecord(record).then(function () { return meta(record); });
        });
      },
      // A mounted disk cannot be deleted: unmount it first.
      remove: function (id) {
        return init().then(readMounts).then(function (units) {
          if (units.indexOf(id) >= 0) throw fail("mounted", "Unmount the hard disk before deleting it.");
          return deleteRecord(id);
        });
      },

      // [idInC, idInD] (null = empty).
      getMounts: function () { return init().then(readMounts); },
      // Puts a disk in a unit (id) or empties it (null), following the rules above.
      setMount: function (unit, id) {
        if (unit !== 0 && unit !== 1) return Promise.reject(fail("bad_unit", "The unit must be C: (0) or D: (1)."));
        return init().then(readMounts).then(function (units) {
          if (id === null || id === undefined) {
            if (unit === 0 && units[1]) throw fail("d_needs_c", "Unmount D: first: TOS would show the disk in D: as C:.");
            units[unit] = null;
            return writeMounts(units).then(function () { return units; });
          }
          if (unit === 1 && !units[0]) throw fail("d_needs_c", "Mount a disk in C: first: TOS would show a disk in D: alone as C:.");
          if (units[1 - unit] === id) throw fail("already_mounted", "This hard disk is already in " + "CD"[1 - unit] + ":.");
          return requireRecord(id).then(function () {
            units[unit] = id;
            return writeMounts(units).then(function () { return units; });
          });
        });
      },
    };
    return api;
  }

  root.PCE_STHardDiskLibrary = { create: create, MAX_BYTES: MAX_BYTES };
  if (typeof module !== "undefined" && module.exports) module.exports = root.PCE_STHardDiskLibrary;
})(typeof self !== "undefined" ? self : this);
