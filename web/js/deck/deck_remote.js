/* Remote workspace sync (WebDAV) for the Neon Deck page, without DOM.
 *
 * The same behavior and stored settings as js/app/remote_sync_ui.js, so the deck and
 * classic.html share one remote configuration and sync state:
 * - manual sync, plus an optional automatic mode that checks the remote ETag every minute
 *   and syncs after IDLE_MS without user input;
 * - the password stays in memory unless "remember" is on (then it is stored unencrypted in
 *   this browser and the deck reconnects on load).
 * The REMOTE SYNC panel in deck_panels.js is the only user of this module. */
(function () {
  "use strict";

  const STORAGE_KEY = "pce_st.remoteWorkspace.v1";
  const CHECK_MS = 60000;
  const IDLE_MS = 5 * 60 * 1000;

  function loadConfig() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function saveConfig(config) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch (e) {
      // Persistence is a convenience; sync still works for this session.
    }
  }

  function ago(timestamp) {
    const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
    if (seconds < 60) return "moments ago";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes + " min ago";
    return Math.round(minutes / 60) + " h ago";
  }

  function errorMessage(err) {
    const text = err && err.message ? err.message : String(err);
    // A cached emulator_worker.js older than the page scripts answers this.
    return /Unknown worker request/.test(text)
      ? text + ". The emulator worker is out of date: reload the page without cache."
      : text;
  }

  const M = window.PCE_STDeckMachine;
  let saved = loadConfig();
  let sync = null;
  let client = null;
  let phase = saved.url ? "disconnected" : "unconfigured";
  let errorText = "";
  let pending = false;
  let running = false;
  let remoteChanged = false;
  let declined = false;
  let lastInput = Date.now();
  let status = "";
  let askConfirm = function () { return Promise.resolve(false); };
  let installed = false;

  function setStatus(text, level) {
    status = text || "";
    if (text) M.log("REMOTE", text, level);
  }

  // LED state and short label, as the remote button of the classic.html library panel.
  function describe() {
    switch (phase) {
      case "unconfigured":
        return { led: "off", label: "NOT CONFIGURED" };
      case "disconnected":
        return { led: "off", label: "NOT CONNECTED (the password is asked each session)" };
      case "syncing":
        return { led: "busy", label: "SYNCING" };
      case "error":
        return { led: "error", label: "ERROR: " + errorText };
      default: {
        const when = saved.syncedAt ? "synchronized " + ago(saved.syncedAt) : "not synchronized yet";
        if (remoteChanged) return { led: "pending", label: "REMOTE CHANGED (" + when + ")" };
        return pending
          ? { led: "pending", label: "LOCAL CHANGES (" + when + ")" }
          : { led: "on", label: "CONNECTED (" + when + ")" };
      }
    }
  }

  function getLibrary() {
    const library = M.getLibrary();
    return library && typeof library.exportWorkspacePackage === "function" ? library : null;
  }

  function persistState(syncState) {
    saved = Object.assign({}, saved, {
      repoId: syncState.repoId,
      lastEtag: syncState.lastEtag,
      lastFingerprint: syncState.lastFingerprint,
      syncedAt: syncState.syncedAt,
      remoteBlobs: syncState.remoteBlobs || [],
    });
    saveConfig(saved);
  }

  // Verifies the remote, builds the coordinator and starts the first sync.
  function establish(params) {
    const remoteApi = window.PCE_STRemoteWorkspace;
    const library = getLibrary();
    if (!remoteApi || !library) return Promise.reject(new Error("Remote sync is unavailable in this build."));
    const candidate = remoteApi.createClient({ url: params.url, user: params.user, password: params.pass });
    return candidate.connect().then(function (identity) {
      const sameRemote = saved.url === params.url && saved.user === params.user &&
        saved.repoId === identity.repoId && (saved.scope || "workspace") === params.scope;
      saved = {
        url: params.url,
        user: params.user,
        scope: params.scope,
        auto: params.auto,
        repoId: identity.repoId,
        lastEtag: sameRemote ? saved.lastEtag : "",
        lastFingerprint: sameRemote ? saved.lastFingerprint : "",
        syncedAt: sameRemote ? saved.syncedAt : 0,
        remoteBlobs: sameRemote ? saved.remoteBlobs || [] : [],
      };
      if (params.remember) saved.password = params.pass;
      saveConfig(saved);
      const factory = params.scope === "library" ? window.PCE_STRemoteLibrary : remoteApi;
      if (!factory) throw new Error("Library synchronization is unavailable in this build.");
      sync = factory.createSync({ client: candidate, library: library, state: saved, save: persistState });
      client = candidate;
      return (sync.prepare ? sync.prepare() : Promise.resolve()).then(function () {
        phase = "connected";
        pending = true;
        errorText = "";
        runSync();
        return identity;
      });
    });
  }

  // params: { url, user, pass, scope, auto, remember }
  function connect(params) {
    let url;
    try {
      url = window.PCE_STRemoteWorkspace.normalizeUrl(params.url);
    } catch (err) {
      setStatus(errorMessage(err), "error");
      return Promise.resolve(false);
    }
    if (!params.user || !params.pass) {
      setStatus("Enter the user name and an application password.", "error");
      return Promise.resolve(false);
    }
    setStatus("Testing connection...");
    return establish(Object.assign({}, params, { url: url })).then(function (identity) {
      setStatus(identity.created ? "Connected. A new remote repository was initialized." : "Connected.");
      return true;
    }).catch(function (err) {
      sync = null;
      client = null;
      phase = "error";
      errorText = errorMessage(err);
      setStatus(errorText, "error");
      return false;
    });
  }

  function confirmMerge(preview) {
    const summary = (preview && preview.summary) || {};
    return askConfirm(
      "The remote workspace already contains data and so does this library. Merge it? " +
      (summary.added || 0) + " new entries are added, " + (summary.duplicates || 0) +
      " duplicates skipped and " + (summary.conflicts || 0) +
      " divergent copies kept side by side. Nothing local is overwritten.");
  }

  function runSync() {
    if (!sync || running) return Promise.resolve();
    running = true;
    phase = "syncing";
    setStatus("Syncing with remote...");
    return sync.sync({
      confirmMerge: confirmMerge,
      onProgress: function (progress) {
        status = "Sync: " + progress.phase + " " + progress.completed + "/" + (progress.total || "?");
      },
    }).then(function (report) {
      phase = "connected";
      if (report.canceled) {
        pending = true;
        declined = true;
        setStatus("Remote merge canceled");
        return;
      }
      pending = false;
      remoteChanged = false;
      declined = false;
      const parts = [];
      if (report.empty) parts.push("remote is empty and there is nothing to publish");
      if (report.pulled) parts.push("pulled");
      if (report.moved) parts.push(report.moved + " rename(s)/move(s) applied");
      if (report.deleted) parts.push(report.deleted + " deletion(s) applied (see TRASH)");
      if (report.pushed) parts.push("published");
      if (report.downloaded) parts.push(report.downloaded + " file(s) downloaded");
      if (report.uploaded) parts.push(report.uploaded + " file(s) uploaded");
      if (report.conflicts) parts.push(report.conflicts + " divergent copies kept");
      setStatus("Remote sync: " + (parts.length ? parts.join(", ") : "up to date"));
    }).catch(function (err) {
      phase = "error";
      errorText = errorMessage(err);
      setStatus("Remote sync failed: " + errorText, "error");
      if (err && (err.code === "auth" || err.code === "forbidden")) {
        sync = null;
        client = null;
        if (saved.password) {
          delete saved.password;
          saveConfig(saved);
        }
      }
    }).then(function () {
      running = false;
    });
  }

  function forget() {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch (e) {
      // Ignore.
    }
    saved = {};
    sync = null;
    client = null;
    pending = false;
    remoteChanged = false;
    phase = "unconfigured";
    setStatus("Remote sync disconnected; stored settings removed.");
  }

  function cleanup() {
    if (!sync || !sync.collectGarbage || running) return;
    setStatus("Cleaning up...");
    sync.collectGarbage().then(function (report) {
      if (report.blank) {
        setStatus("The remote library index is empty, so nothing was removed (it may have been wiped).", "error");
        return;
      }
      setStatus("Removed " + report.deleted + " unused remote file(s)" +
        (report.young ? "; " + report.young + " recent one(s) kept" : ""));
    }).catch(function (err) {
      setStatus(errorMessage(err), "error");
    });
  }

  function isIdle() {
    return Date.now() - lastInput >= IDLE_MS;
  }

  function autoTick() {
    if (!sync || running || phase !== "connected" || declined || saved.auto === false) return;
    const check = remoteChanged || typeof sync.checkRemote !== "function"
      ? Promise.resolve(remoteChanged)
      : sync.checkRemote().catch(function () { return false; });
    check.then(function (changed) {
      if (changed && !remoteChanged) {
        remoteChanged = true;
        setStatus("The remote library changed. Use SYNC to update.");
      }
      if ((remoteChanged || pending) && isIdle()) runSync();
    });
  }

  // Called once the library exists. confirmFn(message) returns a promise of a boolean.
  function install(confirmFn) {
    if (installed || !getLibrary() || !window.PCE_STRemoteWorkspace) return;
    installed = true;
    askConfirm = confirmFn;
    const library = getLibrary();
    if (typeof library.onChange === "function") {
      library.onChange(function () {
        if (running || !sync || phase !== "connected" || pending) return;
        pending = true;
      });
    }
    ["keydown", "pointerdown", "wheel", "touchstart"].forEach(function (name) {
      window.addEventListener(name, function () { lastInput = Date.now(); }, { passive: true, capture: true });
    });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") autoTick();
    });
    window.addEventListener("focus", autoTick);
    setInterval(autoTick, CHECK_MS);
    // Opt-in "remember password": reconnect (and sync) when the page loads.
    if (saved.url && saved.user && saved.password) {
      establish({
        url: saved.url,
        user: saved.user,
        pass: saved.password,
        scope: saved.scope === "library" ? "library" : "workspace",
        auto: saved.auto !== false,
        remember: true,
      }).catch(function (err) {
        sync = null;
        client = null;
        phase = "error";
        errorText = errorMessage(err);
        if (err && (err.code === "auth" || err.code === "forbidden")) {
          delete saved.password;
          saveConfig(saved);
        }
      });
    }
  }

  window.PCE_STDeckRemote = {
    install: install,
    connect: connect,
    runSync: runSync,
    forget: forget,
    cleanup: cleanup,
    describe: describe,
    getSettings: function () {
      return {
        url: saved.url || "",
        user: saved.user || "",
        scope: saved.scope === "library" ? "library" : "workspace",
        auto: saved.auto !== false,
        remember: !!saved.password,
      };
    },
    getStatus: function () { return status; },
    getClient: function () { return sync ? client : null; },
    isAvailable: function () { return !!window.PCE_STRemoteWorkspace; },
    isConnected: function () { return !!sync; },
    isRunning: function () { return running; },
    canCleanup: function () { return !!(sync && sync.collectGarbage) && !running; },
  };
})();
