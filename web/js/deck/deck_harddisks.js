// ACSI hard disks (C: and D:) for the Neon Deck page, without DOM. The same rules as the
// hard-disk panel of classic.html (js/app/harddisk_ui.js), whose logic is repeated here
// because that module builds its own HTML:
//   - at page load the remembered disks are attached before the machine starts;
//   - TOS only looks for hard disks when it boots, so a mount or an unmount on a running
//     machine waits for a restart, and the deck offers to restart now;
//   - D: needs a disk in C: (TOS would show a disk in D: alone as C:); the library
//     (js/core/hd_library.js, setMount) refuses the other cases;
//   - the guest's writes reach the image at once; the disk is saved into the library when
//     the guest has stopped writing for QUIET_MS, and when it leaves the machine;
//   - a new disk is empty and formatted (FAT16).
// Not here: the server copies (harddisks/ folder of remote sync). classic.html has them.
// The HARD DISKS panel (deck_panels.js) reads getView() and calls the actions.
(function () {
  "use strict";

  const QUIET_MS = 3000;
  const CHECK_MS = 1000;
  const LED_HOLD_MS = 900;
  const UNIT_LETTERS = ["C", "D"];
  const SIZES_MB = [8, 16, 32];
  const DEFAULT_MB = 32;

  let app = null;
  let library = null;
  let log = function () {};
  let confirmFn = function () { return Promise.resolve(false); };
  let io = null;

  // What the machine holds (inMachine) and what it will hold after a restart (pendingIds;
  // undefined = no change), by library id.
  const inMachine = [null, null];
  const pendingIds = [undefined, undefined];
  let disks = [];                 // library list
  let mounts = [null, null];      // what the library remembers for each unit
  let busy = "";
  let status = "";
  const lastWrites = [-1, -1];
  const lastChange = [0, 0];
  const saving = [false, false];
  const activity = [null, null];  // { write, until } per unit

  function unitName(unit) {
    return UNIT_LETTERS[unit] + ":";
  }

  function errorText(err) {
    return err && err.message ? err.message : String(err);
  }

  function setStatus(text, level) {
    status = text || "";
    if (text) log("HARD DISK", text, level);
  }

  async function reload() {
    disks = await library.list();
    mounts = await library.getMounts();
  }

  function task(label, work) {
    if (busy || !app) return Promise.resolve();
    busy = label;
    status = label + "...";
    return Promise.resolve().then(work).catch(function (err) {
      setStatus(errorText(err), "error");
    }).finally(function () {
      busy = "";
      return reload().catch(function () { /* the list stays as it was */ });
    });
  }

  async function askRestart(text) {
    const ok = await Promise.resolve(confirmFn("RESTART", text + " Hard disks are only seen when the machine starts. Restart now?"));
    if (!ok) {
      setStatus("The change waits for the next restart (RESTART in the MACHINE panel).");
      return;
    }
    await app.powerCycle();
    setStatus("The machine restarted with the new hard disks.");
  }

  async function saveFromMachine(unit) {
    const id = inMachine[unit];
    if (!id || saving[unit]) return;
    saving[unit] = true;
    try {
      const disk = await app.flushHardDisk(unit);
      if (disk && inMachine[unit] === id && await library.get(id)) await library.save(id, disk.bytes);
    } catch (err) {
      log("HARD DISK", "Could not save the hard disk: " + errorText(err), "error");
    } finally {
      saving[unit] = false;
    }
  }

  // ---- actions ----

  function mount(unit, id) {
    return task("MOUNTING", async function () {
      await library.setMount(unit, id);
      const rec = await library.get(id);
      const result = await app.mountHardDisk(unit, rec.bytes, rec.name);
      if (!result || !result.ok) {
        await library.setMount(unit, inMachine[unit]).catch(function () { /* keep the rules' answer */ });
        throw new Error("The machine did not accept the hard disk.");
      }
      if (result.pending) {
        pendingIds[unit] = id;
        setStatus(rec.name + " goes into " + unitName(unit) + " at the next restart.");
        await askRestart(rec.name + " will be in " + unitName(unit) + " when the machine restarts.");
      } else {
        inMachine[unit] = id;
        setStatus(rec.name + " is in " + unitName(unit) + ".");
      }
    });
  }

  function unmount(unit) {
    return task("UNMOUNTING", async function () {
      await library.setMount(unit, null);
      const result = await app.unmountHardDisk(unit);
      if (result && result.pending) {
        pendingIds[unit] = null;
        setStatus(unitName(unit) + " will be empty after the next restart.");
        await askRestart(unitName(unit) + " will be empty when the machine restarts.");
        return;
      }
      const id = inMachine[unit];
      inMachine[unit] = null;
      if (id && result && result.bytes && await library.get(id)) await library.save(id, result.bytes);
      setStatus(unitName(unit) + " is empty.");
    });
  }

  function create(name, sizeMB) {
    return task("CREATING", async function () {
      const size = SIZES_MB.indexOf(Number(sizeMB)) >= 0 ? Number(sizeMB) : DEFAULT_MB;
      const added = await library.add(String(name || "").trim() || "Hard disk.img", window.PCE_STHardDisk.create({ sizeMB: size }));
      setStatus("Created " + added.name + " (" + size + " MB, empty, FAT16).");
    });
  }

  function addImage(name, bytes) {
    return task("ADDING", async function () {
      const added = await library.add(name, bytes);
      setStatus("Added " + added.name + ".");
    });
  }

  async function upload() {
    const files = await io.pickFiles("", false);
    if (!files.length) return;
    await addImage(files[0].name, await io.readFileBytes(files[0]));
  }

  function download(id) {
    return task("DOWNLOADING", async function () {
      const unit = inMachine.indexOf(id);
      if (unit >= 0) await saveFromMachine(unit);
      const rec = await library.get(id);
      io.downloadBytes(rec.bytes, rec.name);
      setStatus("Downloaded " + rec.name + ".");
    });
  }

  function remove(id) {
    return task("DELETING", async function () {
      if (mounts.indexOf(id) >= 0) throw new Error("Unmount the disk first.");
      const d = disks.find(function (x) { return x.id === id; });
      await library.remove(id);
      setStatus("Deleted " + (d ? d.name : "the disk") + ".");
    });
  }

  // Attaches the remembered disks. Call it before the machine starts: they are then in
  // place when TOS boots, with no restart.
  async function restoreMounts() {
    await library.init();
    const remembered = await library.getMounts();
    for (let u = 0; u < 2; u++) {
      const id = remembered[u];
      if (!id) continue;
      const rec = await library.get(id);
      if (!rec) {
        // A disk that is gone is forgotten. Without C:, D: is dropped too (it would show as C:).
        if (u === 0) { await library.setMount(1, null); await library.setMount(0, null); break; }
        await library.setMount(1, null);
        continue;
      }
      const result = await app.mountHardDisk(u, rec.bytes, rec.name);
      if (result && result.ok) {
        if (result.pending) pendingIds[u] = id;
        else inMachine[u] = id;
      }
    }
    await reload();
  }

  // ---- the view for the panel ----

  function getActivity(unit) {
    const a = activity[unit];
    if (!a || a.until < performance.now()) return null;
    return a.write ? "write" : "read";
  }

  // { disks: [{ id, name, size, unit }], units: [{ letter, name, size, modified, remembered, pending }],
  //   busy, status }
  function getView() {
    const machineState = app ? app.getState() : null;
    return {
      disks: disks.map(function (d) {
        return { id: d.id, name: d.name, size: d.size, unit: mounts.indexOf(d.id) };
      }),
      units: [0, 1].map(function (u) {
        const info = machineState && machineState.hardDisks ? machineState.hardDisks[u] : null;
        const disk = info && info.disk;
        const pending = info && info.pending;
        return {
          letter: UNIT_LETTERS[u],
          name: disk ? disk.name : "",
          size: disk ? disk.size : 0,
          modified: !!(disk && disk.modified),
          remembered: !!mounts[u],
          pending: pending ? (pending.action === "mount" ? "mount " + pending.name : "unmount") : "",
        };
      }),
      busy: busy,
      status: status,
    };
  }

  function attach(options) {
    app = options.app;
    library = options.library;
    log = options.log || log;
    confirmFn = options.confirm || confirmFn;
    io = { pickFiles: options.pickFiles, readFileBytes: options.readFileBytes, downloadBytes: options.downloadBytes };

    app.onHardDiskActivity(function (event) {
      const unit = event && event.unit;
      if (unit !== 0 && unit !== 1) return;
      activity[unit] = { write: event.operation === "write", until: performance.now() + LED_HOLD_MS };
    });
    // A disk left the machine at a restart: keep its last contents.
    app.onHardDiskReleased(function (released) {
      const id = inMachine[released.unit];
      if (!id) return;
      library.get(id).then(function (rec) { return rec ? library.save(id, released.bytes) : null; }).catch(function (err) {
        log("HARD DISK", "Could not save the hard disk: " + errorText(err), "error");
      });
      inMachine[released.unit] = null;
    });
    app.onStateChange(function (machineState) {
      [0, 1].forEach(function (u) {
        const info = machineState.hardDisks && machineState.hardDisks[u];
        if (!info) return;
        if (pendingIds[u] !== undefined && !info.pending) {          // the restart happened
          inMachine[u] = pendingIds[u];
          pendingIds[u] = undefined;
        }
        const writes = info.disk ? info.disk.writes : -1;
        if (writes !== lastWrites[u]) {
          lastWrites[u] = writes;
          lastChange[u] = Date.now();
        }
      });
    });
    setInterval(function () {
      const machineState = app.getState();
      [0, 1].forEach(function (u) {
        const info = machineState.hardDisks && machineState.hardDisks[u];
        if (info && info.disk && info.disk.modified && Date.now() - lastChange[u] >= QUIET_MS) saveFromMachine(u);
      });
    }, CHECK_MS);
    window.addEventListener("pagehide", function () {
      [0, 1].forEach(function (u) { if (inMachine[u]) saveFromMachine(u); });  // best effort
    });
    reload().catch(function (err) { setStatus("The hard-disk library is unavailable: " + errorText(err), "error"); });
  }

  window.PCE_STDeckHardDisks = {
    UNIT_LETTERS: UNIT_LETTERS.slice(),
    SIZES_MB: SIZES_MB.slice(),
    attach: attach,
    restoreMounts: restoreMounts,
    reload: reload,
    getView: getView,
    getActivity: getActivity,
    mount: mount,
    unmount: unmount,
    create: create,
    addImage: addImage,
    upload: upload,
    download: download,
    remove: remove,
  };
})();
