// Hard-disk panel: the disks in the hard-disk library (js/core/hd_library.js), the two ACSI
// units (C: and D:), new blank disks, uploads and downloads. It keeps the library and the
// machine in step:
//   - at page load the remembered disks are attached before the machine starts;
//   - TOS only looks for hard disks when it boots, so mounting or unmounting on a running
//     machine waits for a restart, and a dialog offers to restart now;
//   - the guest's writes reach the image at once; the disk is saved into the library when
//     the guest has stopped writing for QUIET_MS, and when it leaves the machine;
//   - while remote sync is connected, a disk can be uploaded to the server's harddisks/
//     folder and brought back from it, by hand only (js/app/hd_remote.js).
(function () {
  "use strict";

  const QUIET_MS = 3000;
  const CHECK_MS = 1000;

  function formatSize(bytes) {
    return bytes >= 1024 * 1024 ? (bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) ? 1 : 0) + " MB" : Math.round(bytes / 1024) + " KB";
  }

  function download(bytes, name) {
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function formatDate(ms) { return ms ? new Date(ms).toLocaleString() : "date unknown"; }

  // options: { app (the proxy), library (PCE_STHardDiskLibrary instance), panel,
  //            remote (optional: { getClient(), onChange(fn) } from PCE_STRemoteSyncUI) }
  function init(options) {
    const app = options.app, library = options.library, panel = options.panel;
    const remote = options.remote || null;
    const q = function (sel) { return panel.querySelector(sel); };
    const statusEl = q(".hd-status");
    const listEl = q(".hd-list");
    const sizeSelect = q(".hd-size");
    const nameInput = q(".hd-new-name");
    const uploadInput = q(".hd-upload-input");
    const dialog = q(".hd-restart-dialog");
    const dialogText = q(".hd-restart-text");
    const fromServerBtn = q(".hd-from-server");
    const serverDialog = q(".hd-server-dialog");
    const serverList = q(".hd-server-list");
    const NOT_CONNECTED = "Connect remote sync in the floppy library first.";
    function client() { return remote ? remote.getClient() : null; }
    const units = [0, 1].map(function (u) {
      const card = q('.hd-unit[data-unit="' + u + '"]');
      return { name: card.querySelector(".hd-unit-name"), meta: card.querySelector(".hd-unit-meta"), unmount: card.querySelector(".hd-unmount") };
    });

    // What the machine holds (inMachine) and what it will hold after a restart (pendingIds;
    // undefined = no change), by library id.
    const inMachine = [null, null];
    const pendingIds = [undefined, undefined];
    let disks = [];                 // library list
    let mounts = [null, null];      // what the library remembers for each unit
    let busy = false;
    const lastWrites = [-1, -1], lastChange = [0, 0], saving = [false, false];

    function setStatus(text, kind) {
      statusEl.textContent = text;
      statusEl.className = "hd-status snapshot-status" + (kind ? " " + kind : "");
    }

    function nameOf(id) {
      const d = disks.find(function (x) { return x.id === id; });
      return d ? d.name : null;
    }

    function render() {
      const state = app.getState();
      const connected = !!client();
      fromServerBtn.disabled = busy || !connected;
      fromServerBtn.title = connected ? "Bring a hard disk back from the server (folder harddisks/)." : NOT_CONNECTED;
      [0, 1].forEach(function (u) {
        const info = state.hardDisks ? state.hardDisks[u] : { disk: null, pending: null };
        const disk = info && info.disk, pending = info && info.pending;
        const parts = [];
        if (disk) parts.push(formatSize(disk.size) + (disk.modified ? ", unsaved changes" : ""));
        if (pending && pending.action === "mount") parts.push((disk ? "replaced by " : "") + pending.name + " after a restart");
        if (pending && pending.action === "unmount") parts.push("removed after a restart");
        units[u].name.textContent = disk ? disk.name : pending && pending.action === "mount" ? "Empty (for now)" : "Empty";
        units[u].name.classList.toggle("is-empty", !disk);
        units[u].meta.textContent = parts.length ? parts.join("; ") : u === 1 && !mounts[0] ? "Mount a disk in C: first." : "No disk.";
        units[u].unmount.disabled = busy || !mounts[u] || (u === 0 && !!mounts[1]);
        units[u].unmount.title = u === 0 && mounts[1] ? "Unmount D: first: TOS would show the disk in D: as C:." : "Unmount the disk in " + "CD"[u] + ":";
      });

      listEl.textContent = "";
      if (!disks.length) {
        const empty = document.createElement("li");
        empty.className = "hd-list-empty";
        empty.textContent = "No hard disks yet. Create a blank one or upload an image.";
        listEl.appendChild(empty);
      }
      disks.forEach(function (d) {
        const unit = mounts.indexOf(d.id);
        const li = document.createElement("li");
        li.className = "hd-item";
        li.dataset.id = d.id;
        const label = document.createElement("span");
        label.className = "hd-item-name";
        label.textContent = d.name;
        const meta = document.createElement("span");
        meta.className = "hd-item-meta";
        meta.textContent = formatSize(d.size) + (unit >= 0 ? "  |  in " + "CD"[unit] + ":" : "");
        li.appendChild(label);
        li.appendChild(meta);
        const actions = document.createElement("span");
        actions.className = "hd-item-actions";
        function button(cls, text, title, disabled, handler) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "snapshot-btn " + cls;
          b.textContent = text;
          b.title = title;
          b.disabled = busy || disabled;
          b.addEventListener("click", handler);
          actions.appendChild(b);
        }
        button("hd-mount-c", "C:", "Mount in C:", unit >= 0, function () { mount(0, d.id); });
        button("hd-mount-d", "D:", mounts[0] ? "Mount in D:" : "Mount a disk in C: first", unit >= 0 || !mounts[0], function () { mount(1, d.id); });
        button("hd-download", "Download", "Download the image", false, function () { downloadDisk(d.id); });
        button("hd-to-server", "To server", connected ? "Upload this disk to the server (folder harddisks/)" : NOT_CONNECTED,
          !connected, function () { toServer(d.id); });
        button("hd-delete", "Delete", unit >= 0 ? "Unmount it first" : "Delete this hard disk", unit >= 0, function () { removeDisk(d.id); });
        li.appendChild(actions);
        listEl.appendChild(li);
      });
    }

    async function reload() {
      disks = await library.list();
      mounts = await library.getMounts();
      render();
    }

    function guarded(label, work) {
      if (busy) return Promise.resolve();
      busy = true;
      setStatus(label, "busy");
      render();
      return Promise.resolve().then(work).catch(function (err) {
        setStatus(err && err.message ? err.message : String(err), "error");
      }).finally(function () { busy = false; reload().catch(function () { render(); }); });
    }

    // ---- restart dialog ----

    function askRestart(text) {
      dialogText.textContent = text + " Hard disks are only seen when the machine starts.";
      if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    function closeDialog() { if (typeof dialog.close === "function") dialog.close(); else dialog.removeAttribute("open"); }
    q(".hd-restart-now").addEventListener("click", function () {
      closeDialog();
      guarded("Restarting the machine...", async function () {
        await app.powerCycle();
        setStatus("The machine restarted with the new hard disks.", "success");
      });
    });
    q(".hd-restart-later").addEventListener("click", function () {
      closeDialog();
      setStatus("The change waits for the next restart (the reset button).", "");
    });

    // ---- keeping the library in step with the machine ----

    async function saveFromMachine(unit) {
      const id = inMachine[unit];
      if (!id || saving[unit]) return;
      saving[unit] = true;
      try {
        const disk = await app.flushHardDisk(unit);
        if (disk && inMachine[unit] === id && await library.get(id)) await library.save(id, disk.bytes);
      } catch (err) {
        console.error("Could not save the hard disk:", err);
      } finally { saving[unit] = false; }
    }

    // ---- activity LEDs ----
    // Each event lights the unit's LED (green = read, red = write); it blinks until the last
    // event is LED_HOLD_MS old. Only the LED's class changes: it lives in the static markup,
    // so render() never rebuilds it and the blink animation is not restarted (finding 29).
    const LED_HOLD_MS = 900;
    const leds = [0, 1].map(function (u) { return q('.hd-led[data-unit="' + u + '"]'); });
    const ledState = [null, null], ledTimers = [null, null];
    function paintLed(unit) {
      const s = ledState[unit], led = leds[unit];
      if (!led) return;
      led.className = "disklib-mounted-activity hd-led" + (s ? " active disklib-activity-" + s : "");
      led.title = s === "write" ? "Writing" : s === "read" ? "Reading" : "No activity";
      led.setAttribute("aria-label", led.title);
    }
    if (typeof app.onHardDiskActivity === "function") {
      app.onHardDiskActivity(function (activity) {
        const unit = activity && activity.unit;
        if (unit !== 0 && unit !== 1) return;
        const next = activity.operation === "write" ? "write" : "read";
        const changed = ledState[unit] !== next;
        ledState[unit] = next;
        clearTimeout(ledTimers[unit]);
        ledTimers[unit] = setTimeout(function () { ledState[unit] = null; paintLed(unit); }, LED_HOLD_MS);
        if (changed) paintLed(unit);
      });
    }

    // A disk left the machine at a restart: keep its last contents.
    app.onHardDiskReleased(function (released) {
      const id = inMachine[released.unit];
      if (!id) return;
      library.get(id).then(function (rec) { return rec ? library.save(id, released.bytes) : null; })
        .catch(function (err) { console.error("Could not save the hard disk:", err); });
      inMachine[released.unit] = null;
    });

    app.onStateChange(function (state) {
      [0, 1].forEach(function (u) {
        const info = state.hardDisks && state.hardDisks[u];
        if (!info) return;
        if (pendingIds[u] !== undefined && !info.pending) {          // the restart happened
          inMachine[u] = pendingIds[u];
          pendingIds[u] = undefined;
        }
        const writes = info.disk ? info.disk.writes : -1;
        if (writes !== lastWrites[u]) { lastWrites[u] = writes; lastChange[u] = Date.now(); }
      });
      render();
    });

    setInterval(function () {
      const state = app.getState();
      [0, 1].forEach(function (u) {
        const info = state.hardDisks && state.hardDisks[u];
        if (info && info.disk && info.disk.modified && Date.now() - lastChange[u] >= QUIET_MS) saveFromMachine(u);
      });
    }, CHECK_MS);

    window.addEventListener("pagehide", function () {
      [0, 1].forEach(function (u) { if (inMachine[u]) saveFromMachine(u); });  // best effort
    });

    // ---- actions ----

    async function mount(unit, id) {
      return guarded("Mounting...", async function () {
        await library.setMount(unit, id);
        const rec = await library.get(id);
        const result = await app.mountHardDisk(unit, rec.bytes, rec.name);
        if (!result || !result.ok) {
          await library.setMount(unit, inMachine[unit]).catch(function () { /* keep the rules' answer */ });
          throw new Error("The machine did not accept the hard disk.");
        }
        if (result.pending) {
          pendingIds[unit] = id;
          setStatus(rec.name + " goes into " + "CD"[unit] + ": at the next restart.", "");
          askRestart(rec.name + " will be in " + "CD"[unit] + ": when the machine restarts.");
        } else {
          inMachine[unit] = id;
          setStatus(rec.name + " is in " + "CD"[unit] + ":.", "success");
        }
      });
    }

    async function unmount(unit) {
      return guarded("Unmounting...", async function () {
        await library.setMount(unit, null);
        const result = await app.unmountHardDisk(unit);
        if (result && result.pending) {
          pendingIds[unit] = null;
          setStatus("CD"[unit] + ": will be empty after the next restart.", "");
          askRestart("CD"[unit] + ": will be empty when the machine restarts.");
          return;
        }
        const id = inMachine[unit];
        inMachine[unit] = null;
        if (id && result && result.bytes && await library.get(id)) await library.save(id, result.bytes);
        setStatus("CD"[unit] + ": is empty.", "success");
      });
    }

    function downloadDisk(id) {
      return guarded("Preparing the download...", async function () {
        const unit = inMachine.indexOf(id);
        if (unit >= 0) await saveFromMachine(unit);
        const rec = await library.get(id);
        download(rec.bytes, rec.name);
        setStatus("Downloaded " + rec.name + ".", "success");
      });
    }

    // ---- the server (by hand only) ----

    function toServer(id) {
      return guarded("Uploading to the server...", async function () {
        const remoteClient = client();
        if (!remoteClient) throw new Error(NOT_CONNECTED);
        const unit = inMachine.indexOf(id);
        if (unit >= 0) await saveFromMachine(unit);
        const rec = await library.get(id);
        const result = await PCE_STHardDiskRemote.upload(remoteClient, rec.name, rec.bytes, {
          confirmOverwrite: function (info) {
            return window.confirm("The server already has " + info.name + " (" + formatSize(info.size) + ", " +
              formatDate(info.lastModified) + ").\n\nReplace it with the disk in this library?");
          },
        });
        if (result.status === "canceled") setStatus("Not uploaded: the server keeps its " + rec.name + ".", "");
        else setStatus((result.status === "replaced" ? "Replaced " : "Uploaded ") + rec.name + " on the server.", "success");
      });
    }

    function closeServerDialog() {
      if (typeof serverDialog.close === "function") serverDialog.close(); else serverDialog.removeAttribute("open");
    }

    function showServerList(entries) {
      serverList.textContent = "";
      if (!entries.length) {
        const empty = document.createElement("li");
        empty.className = "hd-list-empty";
        empty.textContent = "No hard disks on the server yet. Upload one with To server.";
        serverList.appendChild(empty);
      }
      entries.forEach(function (entry) {
        const li = document.createElement("li");
        li.className = "hd-server-item";
        const label = document.createElement("span");
        label.className = "hd-item-name";
        label.textContent = entry.name;
        const meta = document.createElement("span");
        meta.className = "hd-item-meta";
        meta.textContent = formatSize(entry.size) + "  |  " + formatDate(entry.lastModified);
        const add = document.createElement("button");
        add.type = "button";
        add.className = "snapshot-btn hd-server-add";
        add.textContent = "Add to library";
        add.title = "Copy " + entry.name + " into the hard-disk library";
        add.addEventListener("click", function () { closeServerDialog(); fromServer(entry.name); });
        const actions = document.createElement("span");
        actions.className = "hd-item-actions";
        actions.appendChild(add);
        li.appendChild(label);
        li.appendChild(meta);
        li.appendChild(actions);
        serverList.appendChild(li);
      });
      if (typeof serverDialog.showModal === "function" && !serverDialog.open) serverDialog.showModal();
      else serverDialog.setAttribute("open", "");
    }

    function openServer() {
      return guarded("Listing the server...", async function () {
        const remoteClient = client();
        if (!remoteClient) throw new Error(NOT_CONNECTED);
        const entries = await PCE_STHardDiskRemote.list(remoteClient);
        showServerList(entries);
        setStatus(entries.length + " hard disk(s) on the server.", "");
      });
    }

    function fromServer(name) {
      return guarded("Downloading " + name + " from the server...", async function () {
        const remoteClient = client();
        if (!remoteClient) throw new Error(NOT_CONNECTED);
        const bytes = await PCE_STHardDiskRemote.download(remoteClient, name);
        const added = await library.add(name, bytes);
        setStatus("Added " + added.name + " from the server.", "success");
      });
    }

    fromServerBtn.addEventListener("click", openServer);
    q(".hd-server-close").addEventListener("click", closeServerDialog);
    if (remote) remote.onChange(render);

    function removeDisk(id) {
      return guarded("Deleting...", async function () {
        const name = nameOf(id);
        await library.remove(id);
        setStatus("Deleted " + name + ".", "success");
      });
    }

    units.forEach(function (unit, u) { unit.unmount.addEventListener("click", function () { unmount(u); }); });

    q(".hd-create").addEventListener("click", function () {
      guarded("Creating a blank disk...", async function () {
        const sizeMB = Number(sizeSelect.value);
        const name = (nameInput.value || "").trim() || "Hard disk.img";
        const added = await library.add(name, PCE_STHardDisk.create({ sizeMB: sizeMB }));
        setStatus("Created " + added.name + " (" + sizeMB + " MB, empty, FAT16).", "success");
      });
    });
    q(".hd-upload").addEventListener("click", function () { uploadInput.click(); });
    uploadInput.addEventListener("change", function () {
      const file = uploadInput.files && uploadInput.files[0];
      uploadInput.value = "";
      if (!file) return;
      guarded("Adding " + file.name + "...", async function () {
        const added = await library.add(file.name, new Uint8Array(await file.arrayBuffer()));
        setStatus("Added " + added.name + ".", "success");
      });
    });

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
          if (result.pending) pendingIds[u] = id; else inMachine[u] = id;
        }
      }
      await reload();
    }

    reload().catch(function (err) { setStatus("The hard-disk library is unavailable: " + err.message, "error"); });
    return { restoreMounts: restoreMounts, refresh: reload, mount: mount, unmount: unmount };
  }

  window.PCE_STHardDiskUI = { init: init };
})();
