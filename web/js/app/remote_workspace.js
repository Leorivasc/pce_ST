(function () {
  "use strict";

  /* Remote workspace synchronization (MVP, see implementation/OnlineDrive.md).
   *
   * One `workspace.pcest` package plus a `.pce-st-remote.json` identity file live in
   * a WebDAV folder. Every write is guarded by ETag preconditions (If-Match /
   * If-None-Match), so a concurrent publisher is detected instead of
   * overwritten. Remote content is merged through the library's existing
   * non-destructive import; nothing is ever replaced silently.
   *
   * The module only needs `fetch` and the disk-library API, so it behaves the
   * same with and without the worker proxy. The password is held in memory by
   * the caller and is never persisted by this module. */

  const IDENTITY_FILE = ".pce-st-remote.json";
  const WORKSPACE_FILE = "workspace.pcest";
  // The package replaced by the last publish, and by the first publish of a day.
  const BACKUP_FILE = "workspace.bak.pcest";
  const IDENTITY_FORMAT = "pce-st-remote";
  const PROTOCOL = 1;
  const MAX_ATTEMPTS = 5;

  class RemoteError extends Error {
    constructor(code, message) {
      super(message);
      this.name = "RemoteError";
      this.code = code;
    }
  }

  function isLocalHost(hostname) {
    return hostname === "localhost" || hostname === "127.0.0.1" ||
      hostname === "[::1]" || hostname === "::1";
  }

  /* Returns the normalized folder URL (always ending in "/") or throws. */
  function normalizeUrl(value) {
    let url;
    try {
      url = new URL(String(value || "").trim());
    } catch {
      throw new RemoteError("bad-url", "The WebDAV folder URL is not valid.");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost(url.hostname))) {
      throw new RemoteError("insecure", "HTTPS is required (plain HTTP is only allowed for localhost).");
    }
    if (url.username || url.password) {
      throw new RemoteError("bad-url", "Do not put credentials in the URL.");
    }
    url.hash = "";
    url.search = "";
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return url.toString();
  }

  function decodeXml(text) {
    return String(text).replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, function (all, code) {
      const named = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" }[code.toLowerCase()];
      if (named) return named;
      const value = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : all;
    });
  }

  function decodePath(pathname) {
    return pathname.split("/").map(function (part) {
      try { return decodeURIComponent(part); } catch { return part; }
    }).join("/");
  }

  /* Reads a PROPFIND (Depth 1) answer for the folder at `folderUrl`. Returns its entries
   * in the server's order, without the folder itself: [{name, folder, size, lastModified
   * (ms, 0 when unknown), etag}]. Tolerates any namespace prefix (d:, D:, none) and
   * relative or absolute hrefs; no XML parser is needed (none exists in workers or Node). */
  function parseMultistatus(xml, folderUrl) {
    const base = new URL(folderUrl);
    const self = decodePath(base.pathname).replace(/\/+$/, "");
    function field(body, local) {
      const match = new RegExp("<(?:[\\w.-]+:)?" + local + "(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?" + local + "\\s*>", "i").exec(body);
      return match ? decodeXml(match[1]).trim() : "";
    }
    const entries = [];
    String(xml || "").split(/<(?:[\w.-]+:)?response(?=[\s>])/i).slice(1).forEach(function (part) {
      const body = part.split(/<\/(?:[\w.-]+:)?response\s*>/i)[0];
      const href = field(body, "href");
      if (!href) return;
      let entryPath;
      try {
        entryPath = decodePath(new URL(href, base).pathname).replace(/\/+$/, "");
      } catch {
        return;
      }
      if (entryPath === self) return;
      const name = entryPath.substring(entryPath.lastIndexOf("/") + 1);
      if (!name) return;
      entries.push({
        name: name,
        folder: /<(?:[\w.-]+:)?collection[\s/>]/i.test(body),
        size: Number(field(body, "getcontentlength")) || 0,
        lastModified: Date.parse(field(body, "getlastmodified")) || 0,
        etag: field(body, "getetag"),
      });
    });
    return entries;
  }

  const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop>' +
    "<d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/></d:prop></d:propfind>";

  function basicAuth(user, password) {
    const bytes = new TextEncoder().encode(String(user) + ":" + String(password));
    let binary = "";
    bytes.forEach(function (byte) { binary += String.fromCharCode(byte); });
    return "Basic " + btoa(binary);
  }

  function createClient(options) {
    const config = options || {};
    const baseUrl = normalizeUrl(config.url);
    const fetchFn = config.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    if (!fetchFn) throw new RemoteError("unsupported", "fetch is unavailable.");
    const authorization = basicAuth(config.user || "", config.password || "");

    function request(method, name, extra) {
      const headers = Object.assign({ Authorization: authorization }, extra && extra.headers);
      const init = {
        method: method,
        headers: headers,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      };
      if (extra && extra.body !== undefined) init.body = extra.body;
      return Promise.resolve(fetchFn(baseUrl + name, init)).catch(function (err) {
        throw new RemoteError("network",
          "Could not reach the server. Check the URL, the network and that the " +
          "server allows CORS for this origin (" + (err && err.message ? err.message : err) + ").");
      }).then(function (response) {
        if (response.status === 401) {
          throw new RemoteError("auth", "The server rejected the user name or application password.");
        }
        if (response.status === 403) {
          throw new RemoteError("forbidden", "The account has no permission for this operation.");
        }
        return response;
      });
    }

    function etagOf(response) {
      return response.headers.get("ETag") || "";
    }

    /* Resolves to {status:"missing"} | {status:"unchanged", etag} |
     * {status:"ok", etag, bytes}. */
    function getFile(name, knownEtag, getOptions) {
      const requireEtag = !(getOptions && getOptions.requireEtag === false);
      const headers = knownEtag ? { "If-None-Match": knownEtag } : {};
      return request("GET", name, { headers: headers }).then(function (response) {
        if (response.status === 404) return { status: "missing" };
        if (response.status === 304) return { status: "unchanged", etag: knownEtag };
        if (!response.ok) throw new RemoteError("http", "Server error " + response.status + " reading " + name + ".");
        const etag = etagOf(response);
        if (!etag && requireEtag) {
          throw new RemoteError("no-etag",
            "The server did not expose an ETag header (CORS must expose ETag).");
        }
        return response.arrayBuffer().then(function (buffer) {
          return { status: "ok", etag: etag, bytes: new Uint8Array(buffer) };
        });
      });
    }

    /* `precondition` is {ifMatch: etag} or {ifNoneMatch: "*"}.
     * Resolves to {status:"ok", etag} or {status:"conflict"} on 412/409. */
    function putFile(name, bytes, precondition, putOptions) {
      const skipEtag = !!(putOptions && putOptions.skipEtag);
      const headers = { "Content-Type": "application/octet-stream" };
      if (precondition && precondition.ifMatch) headers["If-Match"] = precondition.ifMatch;
      if (precondition && precondition.ifNoneMatch) headers["If-None-Match"] = precondition.ifNoneMatch;
      return request("PUT", name, { headers: headers, body: bytes }).then(function (response) {
        if (response.status === 412 || response.status === 409) {
          return { status: "conflict", httpStatus: response.status };
        }
        if (response.status === 404 || response.status === 405) {
          throw new RemoteError("missing-folder", "The WebDAV folder does not exist or does not accept uploads.");
        }
        if (!response.ok) throw new RemoteError("http", "Server error " + response.status + " writing " + name + ".");
        let etag = etagOf(response);
        if (etag || skipEtag) return { status: "ok", etag: etag };
        // Some servers omit the ETag on PUT; read it back (same CORS rule).
        return request("HEAD", name).then(function (head) {
          etag = etagOf(head);
          if (!etag) {
            throw new RemoteError("no-etag",
              "The server did not expose an ETag header (CORS must expose ETag).");
          }
          return { status: "ok", etag: etag };
        });
      });
    }

    /* True when the file exists (HEAD), without transferring its content. */
    function exists(name) {
      return request("HEAD", name).then(function (response) {
        if (response.status === 404) return false;
        if (!response.ok) throw new RemoteError("http", "Server error " + response.status + " checking " + name + ".");
        return true;
      });
    }

    /* Resolves to {status:"missing"} | {status:"ok", etag, lastModified, size} (ms and
     * bytes, 0 when the server sends none), without the body. */
    function head(name) {
      return request("HEAD", name).then(function (response) {
        if (response.status === 404) return { status: "missing" };
        if (!response.ok) throw new RemoteError("http", "Server error " + response.status + " checking " + name + ".");
        return {
          status: "ok",
          etag: etagOf(response),
          lastModified: Date.parse(response.headers.get("Last-Modified") || "") || 0,
          size: Number(response.headers.get("Content-Length")) || 0,
        };
      });
    }

    /* Lists a folder (PROPFIND, Depth 1; needs PROPFIND in the CORS methods and Depth in
     * the allowed headers). Resolves to null when the folder does not exist, otherwise to
     * the entries of parseMultistatus. */
    function list(folder) {
      const headers = { Depth: "1", "Content-Type": "application/xml; charset=utf-8" };
      return request("PROPFIND", folder, { headers: headers, body: PROPFIND_BODY }).then(function (response) {
        if (response.status === 404) return null;
        if (response.status === 405) {
          throw new RemoteError("http", "The server does not allow PROPFIND (check the CORS methods).");
        }
        if (response.status !== 207 && !response.ok) {
          throw new RemoteError("http", "Server error " + response.status + " listing " + folder + ".");
        }
        return response.text().then(function (xml) { return parseMultistatus(xml, baseUrl + folder); });
      });
    }

    /* Deletes a file; resolves to true when it existed. Needs DELETE in the CORS methods. */
    function deleteFile(name) {
      return request("DELETE", name).then(function (response) {
        if (response.status === 404) return false;
        if (response.status === 405) {
          throw new RemoteError("http", "The server does not allow DELETE (check the CORS methods).");
        }
        if (!response.ok) throw new RemoteError("http", "Server error " + response.status + " deleting " + name + ".");
        return true;
      });
    }

    /* Creates a collection; an existing one (405) is fine. */
    function mkcol(name) {
      return request("MKCOL", name).then(function (response) {
        if (response.status === 201 || response.status === 405) return;
        if (response.status === 409) {
          throw new RemoteError("missing-folder", "The WebDAV folder does not exist.");
        }
        throw new RemoteError("http", "Server error " + response.status + " creating " + name + " (does CORS allow MKCOL?).");
      });
    }

    function identityBytes(repoId) {
      return new TextEncoder().encode(JSON.stringify({
        format: IDENTITY_FORMAT,
        protocol: PROTOCOL,
        kind: "workspace",
        repoId: repoId,
        createdAt: new Date().toISOString(),
      }));
    }

    function newRepoId() {
      if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
        return globalThis.crypto.randomUUID();
      }
      return "repo-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    }

    /* Verifies connectivity, authentication, ETag support and repository
     * identity. Creates the identity file when the folder is empty. Resolves to
     * {repoId, created}. */
    function connect() {
      return getFile(IDENTITY_FILE).then(function (identity) {
        if (identity.status === "ok") {
          let parsed = null;
          try {
            parsed = JSON.parse(new TextDecoder().decode(identity.bytes));
          } catch {
            parsed = null;
          }
          if (!parsed || parsed.format !== IDENTITY_FORMAT || typeof parsed.repoId !== "string") {
            throw new RemoteError("not-repository", "This folder contains " + IDENTITY_FILE +
              " but it is not a PCE_ST remote repository.");
          }
          if (parsed.protocol > PROTOCOL) {
            throw new RemoteError("newer-protocol", "This repository uses a newer protocol; update PCE_ST.");
          }
          return { repoId: parsed.repoId, created: false };
        }
        const repoId = newRepoId();
        return putFile(IDENTITY_FILE, identityBytes(repoId), { ifNoneMatch: "*" })
          .then(function (result) {
            if (result.status === "conflict") return connect();
            return { repoId: repoId, created: true };
          });
      });
    }

    return {
      baseUrl: baseUrl,
      getFile: getFile,
      putFile: putFile,
      exists: exists,
      head: head,
      list: list,
      deleteFile: deleteFile,
      mkcol: mkcol,
      connect: connect,
    };
  }

  /* Deterministic description of the workspace content: independent of export
   * timestamps, so equal fingerprints mean "nothing to publish". */
  function fingerprint(manifest) {
    const library = (manifest && manifest.library || []).map(function (entry) {
      return [
        entry.id, entry.folderId || "root", entry.name, entry.sha256,
        entry.preferredRevisionId || "",
        (entry.revisions || []).map(function (revision) {
          return revision.id + ":" + revision.sha256 + ":" + (revision.parentId || "");
        }),
      ];
    }).sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    const folders = (manifest && manifest.folders || []).map(function (folder) {
      return [folder.id, folder.name, folder.parentId || ""];
    }).sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    const workspace = manifest && manifest.workspace || {};
    const parts = [library, folders, workspace.devices || {}, workspace.writeProtected || {}];
    const tombstones = (manifest && manifest.tombstones || []).map(function (item) { return item.kind + ":" + item.id; }).sort();
    if (tombstones.length) parts.push(tombstones); // appended only when present: older fingerprints stay valid
    return JSON.stringify(parts);
  }

  function hasRemoteChanged(client, name, state) {
    return client.head(name).then(function (remote) {
      return remote.status === "ok" && !!remote.etag && remote.etag !== state.lastEtag;
    });
  }

  /* Synchronization coordinator. `state` is the persisted per-connection
   * record {repoId, lastEtag, lastFingerprint}; `save(state)` persists it. */
  function createSync(options) {
    const config = options || {};
    const client = config.client;
    const library = config.library;
    const state = Object.assign(
      { repoId: "", lastEtag: "", lastFingerprint: "", syncedAt: 0 }, config.state);

    function persist() {
      if (typeof config.save === "function") config.save(Object.assign({}, state));
    }

    // Copies the package about to be replaced. One with no floppies is never
    // copied over a backup, and a failed backup aborts the publish.
    function backupWorkspace() {
      return client.getFile(WORKSPACE_FILE, "").then(function (current) {
        if (current.status !== "ok") return null;
        return library.inspectPackage(new Uint8Array(current.bytes).buffer).then(function (held) {
          if (!held.entries.length) return null;
          const daily = "workspace." + new Date().toISOString().slice(0, 10) + ".bak.pcest";
          return client.putFile(BACKUP_FILE, current.bytes, null, { skipEtag: true }).then(function (result) {
            if (result.status !== "ok") throw new RemoteError("backup", "Could not back up workspace.pcest.");
            // A conflict here only means that today's copy already exists.
            return client.putFile(daily, current.bytes, { ifNoneMatch: "*" }, { skipEtag: true });
          });
        });
      });
    }

    function exportLocal() {
      return Promise.resolve(library.flush ? library.flush() : null).then(function () {
        return library.exportWorkspacePackage({ fileName: WORKSPACE_FILE });
      }).then(function (result) {
        const raw = result.bytes || (result.buffer && new Uint8Array(result.buffer));
        if (!raw) throw new RemoteError("export", "Workspace export returned no data.");
        return {
          bytes: new Uint8Array(raw),
          fingerprint: fingerprint(result.manifest),
          entries: result.manifest && result.manifest.library ? result.manifest.library.length : 0,
        };
      });
    }

    // An empty workspace that never synced has nothing to publish.
    function isDirty(local) {
      if (!state.syncedAt && !local.entries) return false;
      return local.fingerprint !== state.lastFingerprint;
    }

    /* Pulls remote changes, merges them non-destructively and publishes local
     * changes. `confirmMerge(preview)` may veto a merge (resolve false). */
    function sync(syncOptions) {
      const opts = syncOptions || {};
      const report = { pulled: false, pushed: false, conflicts: 0, summary: null };

      function attempt(count) {
        if (count > MAX_ATTEMPTS) {
          return Promise.reject(new RemoteError("busy",
            "The remote workspace keeps changing; try again in a moment."));
        }
        return Promise.all([exportLocal(), library.isBlank()]).then(function (both) {
          const local = both[0];
          // A blank library downloads the remote and never publishes over it.
          const blank = both[1];
          return client.getFile(WORKSPACE_FILE, blank ? "" : state.lastEtag).then(function (remote) {
            if (remote.status === "missing") {
              if (!local.entries) {
                report.empty = true;
                return null;
              }
              return publish(local, { ifNoneMatch: "*" }, count);
            }
            const remoteChanged = remote.status === "ok" && (blank || remote.etag !== state.lastEtag);
            if (!remoteChanged) {
              if (!isDirty(local)) return null;
              return publish(local, { ifMatch: state.lastEtag }, count);
            }
            return mergeRemote(remote, local).then(function (merged) {
              if (merged === null) {
                report.canceled = true;
                return null;
              }
              return exportLocal().then(function (after) {
                // A clean local workspace that merged remote content is
                // already identical to the remote: nothing to publish.
                if (blank || !isDirty(local)) {
                  state.lastEtag = remote.etag;
                  state.lastFingerprint = after.fingerprint;
                  persist();
                  return null;
                }
                return publish(after, { ifMatch: remote.etag }, count);
              });
            });
          });
        });
      }

      function mergeRemote(remote, local) {
        const previewBytes = new Uint8Array(remote.bytes);
        const commitBytes = new Uint8Array(remote.bytes);
        return library.previewImport(previewBytes.buffer, { keepCopies: true }).then(function (preview) {
          const firstSync = !state.syncedAt && local.entries > 0;
          const veto = typeof opts.confirmMerge === "function" && firstSync
            ? Promise.resolve(opts.confirmMerge(preview))
            : Promise.resolve(true);
          return veto.then(function (accepted) {
            if (!accepted) return null;
            return library.importPackage(commitBytes.buffer, { keepCopies: true }).then(function (result) {
              report.pulled = true;
              report.summary = result.summary || preview.summary || {};
              report.conflicts = report.summary.conflicts | 0;
              return { summary: report.summary };
            });
          });
        });
      }

      function publish(local, precondition, count) {
        return Promise.resolve(precondition.ifMatch ? backupWorkspace() : null).then(function () {
          return client.putFile(WORKSPACE_FILE, local.bytes, precondition);
        }).then(function (result) {
          if (result.status === "conflict") {
            // Another client published first: forget the stale ETag so the
            // next attempt downloads and merges the newer remote.
            state.lastEtag = "";
            return attempt(count + 1);
          }
          state.lastEtag = result.etag;
          state.lastFingerprint = local.fingerprint;
          report.pushed = true;
          persist();
          return null;
        });
      }

      return attempt(1).then(function () {
        if (report.canceled) return report;
        state.syncedAt = Date.now();
        persist();
        return report;
      });
    }

    /* True when the local workspace differs from the last synchronized one. */
    function hasLocalChanges() {
      return exportLocal().then(isDirty);
    }

    return {
      sync: sync,
      hasLocalChanges: hasLocalChanges,
      /* Cheap poll (HEAD): true when the remote file changed since our last sync. */
      checkRemote: function () { return hasRemoteChanged(client, WORKSPACE_FILE, state); },
      getState: function () { return Object.assign({}, state); },
    };
  }

  window.PCE_STRemoteWorkspace = {
    IDENTITY_FILE: IDENTITY_FILE,
    WORKSPACE_FILE: WORKSPACE_FILE,
    hasRemoteChanged: hasRemoteChanged,
    RemoteError: RemoteError,
    normalizeUrl: normalizeUrl,
    parseMultistatus: parseMultistatus,
    createClient: createClient,
    createSync: createSync,
    fingerprint: fingerprint,
  };
})();
