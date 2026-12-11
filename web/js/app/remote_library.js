(function () {
  "use strict";

  /* Remote full-library synchronization (Phase 2a, see
   * implementation/OnlineDrive.md).
   *
   * Remote layout (next to `.pce-st-remote.json`):
   *   library.json            the schema-v1 manifest, guarded by its ETag
   *   library.bak.json        the manifest replaced by the last publish
   *   library.<day>.bak.json  the manifest replaced by that day's first publish
   *   blobs/<sha256>.<type>   immutable content-addressed payloads
   *
   * Only blobs the other side lacks are transferred. Remote entries are merged
   * through the library's existing non-destructive import, so conflicts keep
   * both variants. This slice is additive: new entries, new revisions and new
   * folders propagate; deletes, renames and moves do not (tombstones and
   * metadata merge are Phase 2b). Mounts are intentionally not synchronized. */

  const MANIFEST_FILE = "library.json";
  const BACKUP_FILE = "library.bak.json";
  const BLOB_DIR = "blobs/";
  const BLOB_TYPES = ["st", "prg", "stx"];
  const MAX_ATTEMPTS = 5;
  const GC_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  const BATCH_BYTES = 48 * 1024 * 1024;

  function remoteError(code, message) {
    return new window.PCE_STRemoteWorkspace.RemoteError(code, message);
  }

  /* Every blob a manifest references: sha -> {path, size}. */
  function blobsOf(manifest) {
    const blobs = new Map();
    (manifest.library || []).forEach(function (entry) {
      blobs.set(entry.sha256, { path: entry.path, size: entry.size });
      (entry.revisions || []).forEach(function (revision) {
        blobs.set(revision.sha256, { path: revision.path, size: revision.size });
      });
    });
    return blobs;
  }

  function blobsOfEntry(entry) {
    return blobsOf({ library: [entry] });
  }

  /* No entries and no deletion records: nothing was deleted on purpose. */
  function isBlank(manifest) {
    return !(manifest.library || []).length && !(manifest.tombstones || []).length;
  }

  /* True when the local entry already holds everything the remote one has. */
  function sameContent(local, remote) {
    if (!local || local.sha256 !== remote.sha256) return false;
    const have = new Set((local.revisions || []).map(function (revision) {
      return revision.id + ":" + revision.sha256;
    }));
    return (remote.revisions || []).every(function (revision) {
      return have.has(revision.id + ":" + revision.sha256);
    });
  }

  function createSync(options) {
    const config = options || {};
    const client = config.client;
    const library = config.library;
    const packageApi = window.PCE_STLibraryPackage.createApi();
    const archiveApi = window.PCE_STLibraryArchive.createApi();
    const fingerprint = window.PCE_STRemoteWorkspace.fingerprint;
    const state = Object.assign(
      { repoId: "", lastEtag: "", lastFingerprint: "", syncedAt: 0, remoteBlobs: [] }, config.state);

    function copyOf(entry) {
      return { id: entry.id, name: entry.name, folderId: entry.folderId, shas: Array.from(blobsOfEntry(entry).keys()) };
    }

    /* Entries of `previous` that `next` drops with neither a deletion record nor
     * a redundant copy to stand for them. */
    function lostEntries(previous, next) {
      const kept = new Set((next.library || []).map(function (entry) { return entry.id; }));
      (next.tombstones || []).forEach(function (item) { kept.add(item.id); });
      return (previous.library || []).filter(function (entry) {
        return !kept.has(entry.id) && !(next.library || []).some(function (other) {
          return other.sha256 === entry.sha256 && packageApi.isRedundantCopy(copyOf(other), copyOf(entry));
        });
      });
    }

    function persist() {
      if (typeof config.save === "function") config.save(Object.assign({}, state));
    }

    function stripManifest(manifest) {
      const copy = Object.assign({}, manifest);
      delete copy.workspace; // mounts are per browser, never synchronized
      return copy;
    }

    function localManifest() {
      return Promise.resolve(library.flush ? library.flush() : null).then(function () {
        return library.getManifest();
      }).then(stripManifest);
    }

    function isDirty(manifest) {
      if (!state.syncedAt && !(manifest.library || []).length) return false;
      return fingerprint(manifest) !== state.lastFingerprint;
    }

    function progress(opts, phase, completed, total, current) {
      if (opts && typeof opts.onProgress === "function") {
        opts.onProgress({ phase: phase, completed: completed, total: total, current: current || "" });
      }
    }

    /* The hash identifies a blob; the extension is only a hint. A converted XEX
     * keeps its original bytes as a revision of an ATR entry, so the manifest
     * can name `<sha>.atr` while the first uploader stored `<sha>.xex`. When the
     * named file is missing, the same hash under the other type is tried; the
     * SHA-256 check below still guarantees the content. */
    function blobPaths(sha, blob) {
      const paths = [blob.path];
      BLOB_TYPES.forEach(function (type) {
        const path = BLOB_DIR + sha + "." + type;
        if (paths.indexOf(path) < 0) paths.push(path);
      });
      return paths;
    }

    function fetchBlob(paths) {
      return client.getFile(paths[0], "", { requireEtag: false }).then(function (result) {
        if (result.status === "ok" || paths.length === 1) return { result: result, path: paths[0] };
        return fetchBlob(paths.slice(1));
      });
    }

    function downloadBlob(sha, blob, opts, counters) {
      progress(opts, "download", counters.done, counters.total, blob.path);
      return fetchBlob(blobPaths(sha, blob)).then(function (found) {
        if (found.result.status !== "ok") {
          throw remoteError("missing-blob", "The remote is missing " + blob.path + ".");
        }
        if (packageApi.sha256(found.result.bytes) !== sha) {
          throw remoteError("corrupt-blob", "The remote blob " + found.path + " failed its SHA-256 check.");
        }
        counters.done++;
        return found.result.bytes;
      });
    }

    /* Merges the remote manifest into the local library, downloading only the
     * blobs that are missing. Resolves to {added, conflicts, downloaded} or
     * null when `confirmMerge` vetoed it. */
    function tombstoneMap(manifest) {
      const map = new Map();
      (manifest.tombstones || []).forEach(function (item) { map.set(item.id, item); });
      return map;
    }

    /* Remote folders keep the local name/parent when the id exists here, so the
     * importer never duplicates a renamed folder; renames are merged separately. */
    function foldersForImport(remoteManifest, localMan, localTombs, used) {
      const local = new Map((localMan.folders || []).map(function (folder) { return [folder.id, folder]; }));
      return (remoteManifest.folders || []).filter(function (folder) {
        return !localTombs.has(folder.id) || used.has(folder.id);
      }).map(function (folder) {
        const mine = local.get(folder.id);
        return mine ? Object.assign({}, folder, { name: mine.name, parentId: mine.parentId }) : folder;
      });
    }

    /* Merges renames and moves (newest change wins); resolves to
     * {changed, newer}: applied changes, and local values newer than the remote. */
    function applyMetadata(remoteManifest) {
      const entries = (remoteManifest.library || []).map(function (entry) {
        return { id: entry.id, name: entry.name, folderId: entry.folderId, metaModifiedAt: entry.metaModifiedAt };
      });
      return library.applyMetadata({ entries: entries, folders: remoteManifest.folders || [] }).then(function (result) {
        return { changed: result.moved + result.renamed, newer: result.newer };
      });
    }

    /* Applies the remote deletions after the merge; resolves to the count of
     * entries and folders moved to the trash or removed. */
    function applyDeletions(remoteManifest, resurrected) {
      return Promise.resolve(resurrected.length ? library.dropTombstones(resurrected) : null).then(function () {
        const list = (remoteManifest.tombstones || []).filter(function (item) {
          return resurrected.indexOf(item.id) < 0;
        });
        return list.length ? library.applyTombstones(list) : { deleted: 0, kept: 0 };
      }).then(function (result) { return result.deleted; });
    }

    function pull(remoteManifest, localMan, opts) {
      const localEntries = new Map();
      (localMan.library || []).forEach(function (entry) { localEntries.set(entry.id, entry); });
      const localHashes = new Set(blobsOf(localMan).keys());
      const localTombs = tombstoneMap(localMan);
      const resurrected = [];
      const pending = (remoteManifest.library || []).filter(function (entry) {
        if (sameContent(localEntries.get(entry.id), entry)) return false;
        const tomb = localTombs.get(entry.id);
        if (!tomb) return true;
        // A local deletion hides remote copies it covered; a newer edit wins.
        const known = new Set(tomb.shas || []);
        let covered = Date.parse(entry.modifiedAt) < tomb.deletedAt;
        blobsOfEntry(entry).forEach(function (blob, sha) { if (!known.has(sha)) covered = false; });
        if (!covered) resurrected.push(entry.id);
        return !covered;
      });
      const added = pending.filter(function (entry) { return !localEntries.has(entry.id); }).length;
      const summary = { added: added, conflicts: pending.length - added, duplicates: 0 };
      const result = { added: added, conflicts: summary.conflicts, downloaded: 0, deleted: 0, moved: 0, metaNewer: 0 };
      // Remote folders the library lacks (even empty ones) are merged too.
      const localFolders = new Set((localMan.folders || []).map(function (folder) { return folder.id; }));
      const newFolders = (remoteManifest.folders || []).filter(function (folder) {
        return folder.id !== "root" && !localFolders.has(folder.id) && !localTombs.has(folder.id);
      });
      result.folders = newFolders.length;
      if (!pending.length) {
        const folderImport = newFolders.length
          ? importBatch([], Object.assign({}, remoteManifest, { folders: foldersForImport(remoteManifest, localMan, localTombs, new Set()) }),
            localHashes, new Map(), { done: 0, total: 0 }, opts)
          : null;
        return Promise.resolve(folderImport).then(function () {
          return applyMetadata(remoteManifest);
        }).then(function (meta) {
          result.moved = meta.changed;
          result.metaNewer = meta.newer;
          return applyDeletions(remoteManifest, resurrected);
        }).then(function (deleted) {
          result.deleted = deleted;
          return result;
        });
      }

      const firstSync = !state.syncedAt && (localMan.library || []).length > 0;
      const veto = typeof opts.confirmMerge === "function" && firstSync
        ? Promise.resolve(opts.confirmMerge({ summary: summary }))
        : Promise.resolve(true);
      return veto.then(function (accepted) {
        if (!accepted) return null;
        const wanted = new Map();
        pending.forEach(function (entry) {
          blobsOfEntry(entry).forEach(function (blob, sha) {
            if (!localHashes.has(sha)) wanted.set(sha, blob);
          });
        });
        const counters = { done: 0, total: wanted.size };
        // Batches keep memory and the importer's per-archive limits bounded.
        const batches = [];
        let batch = [];
        let batchBytes = 0;
        pending.forEach(function (entry) {
          let size = 0;
          blobsOfEntry(entry).forEach(function (blob) { size += blob.size; });
          if (batch.length && batchBytes + size > BATCH_BYTES) {
            batches.push(batch);
            batch = [];
            batchBytes = 0;
          }
          batch.push(entry);
          batchBytes += size;
        });
        batches.push(batch);

        // Folders the local side deleted stay deleted unless a pulled entry lives in them.
        const used = new Set(pending.map(function (entry) { return entry.folderId || "root"; }));
        const base = Object.assign({}, remoteManifest, { folders: foldersForImport(remoteManifest, localMan, localTombs, used) });
        let chain = Promise.resolve();
        batches.forEach(function (group) {
          chain = chain.then(function () { return importBatch(group, base, localHashes, wanted, counters, opts); });
        });
        return chain.then(function () {
          return applyMetadata(remoteManifest);
        }).then(function (meta) {
          result.moved = meta.changed;
          result.metaNewer = meta.newer;
          return applyDeletions(remoteManifest, resurrected);
        }).then(function (deleted) {
          result.downloaded = counters.done;
          result.deleted = deleted;
          return result;
        });
      });
    }

    function importBatch(group, remoteManifest, localHashes, wanted, counters, opts) {
      const files = new Map();
      const manifest = Object.assign({}, remoteManifest, { library: group });
      let chain = Promise.resolve();
      group.forEach(function (entry) {
        blobsOfEntry(entry).forEach(function (blob, sha) {
          if (files.has(blob.path)) return;
          files.set(blob.path, null);
          chain = chain.then(function () {
            if (localHashes.has(sha)) return library.readBlob(sha);
            return downloadBlob(sha, wanted.get(sha) || blob, opts, counters);
          }).then(function (bytes) {
            if (!bytes) throw remoteError("missing-blob", "Local blob " + blob.path + " is unavailable.");
            files.set(blob.path, bytes);
          });
        });
      });
      return chain.then(function () {
        const entries = [{ name: "library.json", bytes: new TextEncoder().encode(JSON.stringify(manifest)) }];
        files.forEach(function (bytes, path) { entries.push({ name: path, bytes: bytes }); });
        return archiveApi.write(entries);
      }).then(function (zip) {
        progress(opts, "import", 0, 1, "");
        return library.importPackage(new Uint8Array(zip).buffer, { keepCopies: true });
      });
    }

    /* Checks and copies the manifest about to be replaced by `next`. Resolves
     * to the entries `next` would lose, in which case nothing is written. An
     * empty manifest is never copied over a backup, and a failed backup aborts
     * the publish. */
    function backupManifest(next) {
      return client.getFile(MANIFEST_FILE, "").then(function (current) {
        if (current.status !== "ok") return [];
        const manifest = JSON.parse(new TextDecoder().decode(current.bytes));
        const lost = lostEntries(manifest, next);
        if (lost.length || !(manifest.library || []).length) return lost;
        const daily = "library." + new Date().toISOString().slice(0, 10) + ".bak.json";
        return client.putFile(BACKUP_FILE, current.bytes, null, { skipEtag: true }).then(function (result) {
          if (result.status !== "ok") throw remoteError("backup", "Could not back up library.json.");
          // A conflict here only means that today's copy already exists.
          return client.putFile(daily, current.bytes, { ifNoneMatch: "*" }, { skipEtag: true });
        }).then(function () { return []; });
      });
    }

    /* Uploads blobs the remote does not have yet, then the manifest. */
    function publish(manifest, knownRemote, precondition, opts, report) {
      const blobs = blobsOf(manifest);
      const missing = [];
      blobs.forEach(function (blob, sha) {
        if (!knownRemote.has(sha)) missing.push({ sha: sha, blob: blob });
      });
      let done = 0;
      let chain = Promise.resolve();
      missing.forEach(function (item) {
        chain = chain.then(function () {
          progress(opts, "upload", done, missing.length, item.blob.path);
          return client.exists(item.blob.path).then(function (present) {
            if (present) return null;
            return library.readBlob(item.sha).then(function (bytes) {
              if (!bytes) throw remoteError("missing-blob", "Local blob " + item.blob.path + " is unavailable.");
              return client.putFile(item.blob.path, bytes, { ifNoneMatch: "*" }, { skipEtag: true });
            }).then(function (result) {
              if (result.status === "conflict" && result.httpStatus === 409) {
                throw remoteError("missing-folder", "The remote blobs/ folder is missing.");
              }
              if (result.status === "ok") report.uploaded++;
            });
          }).then(function () {
            knownRemote.add(item.sha);
            done++;
          });
        });
      });
      return chain.then(function () {
        return precondition.ifMatch ? backupManifest(manifest) : [];
      }).then(function (lost) {
        if (lost.length) return { status: "lost", lost: lost };
        const bytes = new TextEncoder().encode(JSON.stringify(manifest));
        return client.putFile(MANIFEST_FILE, bytes, precondition);
      }).then(function (result) {
        if (result.status !== "ok") return result;
        state.lastEtag = result.etag;
        state.lastFingerprint = fingerprint(manifest);
        state.remoteBlobs = Array.from(knownRemote);
        report.pushed = true;
        persist();
        return result;
      });
    }

    function sync(syncOptions) {
      const opts = syncOptions || {};
      const report = { pulled: false, pushed: false, conflicts: 0, deleted: 0, downloaded: 0, uploaded: 0, summary: null };

      const missed = new Set(); // entries a previous attempt would have lost

      function attempt(count) {
        if (count > MAX_ATTEMPTS) {
          return Promise.reject(remoteError("busy", "The remote library keeps changing; try again in a moment."));
        }
        return localManifest().then(function (local) {
          // A blank library (new browser, cleared storage) always downloads and
          // merges the remote instead of publishing over it.
          const blank = isBlank(local);
          return client.getFile(MANIFEST_FILE, blank ? "" : state.lastEtag).then(function (remote) {
            const known = new Set(state.remoteBlobs);
            if (remote.status === "missing") {
              if (!(local.library || []).length) {
                report.empty = true;
                return null;
              }
              return publishOrRetry(local, known, { ifNoneMatch: "*" }, count);
            }
            const remoteChanged = remote.status === "ok" && (blank || remote.etag !== state.lastEtag);
            if (!remoteChanged) {
              if (!isDirty(local)) return null;
              return publishOrRetry(local, known, { ifMatch: state.lastEtag }, count);
            }
            let remoteManifest;
            try {
              remoteManifest = JSON.parse(new TextDecoder().decode(remote.bytes));
              packageApi.validateManifest(remoteManifest);
            } catch (err) {
              throw remoteError("bad-manifest", "The remote library.json is not valid: " + (err && err.message ? err.message : err));
            }
            blobsOf(remoteManifest).forEach(function (blob, sha) { known.add(sha); });
            return pull(remoteManifest, local, opts).then(function (pulled) {
              if (pulled === null) {
                report.canceled = true;
                return null;
              }
              report.pulled = pulled.added > 0 || pulled.conflicts > 0 || pulled.deleted > 0 || pulled.folders > 0 || pulled.moved > 0;
              report.deleted = pulled.deleted;
              report.moved = pulled.moved;
              report.conflicts = pulled.conflicts;
              report.downloaded = pulled.downloaded;
              report.summary = pulled;
              return localManifest().then(function (after) {
                if (!isDirty(local) && !pulled.metaNewer) {
                  state.lastEtag = remote.etag;
                  state.lastFingerprint = fingerprint(after);
                  state.remoteBlobs = Array.from(known);
                  persist();
                  return null;
                }
                return publishOrRetry(after, known, { ifMatch: remote.etag }, count);
              });
            });
          });
        });
      }

      function publishOrRetry(manifest, known, precondition, count) {
        return publish(manifest, known, precondition, opts, report).then(function (result) {
          if (result.status === "ok") return null;
          const lost = result.lost || [];
          const again = lost.filter(function (entry) { return missed.has(entry.id); });
          if (again.length) {
            throw remoteError("lost-entries", "Nothing was published: " +
              again.map(function (entry) { return entry.name; }).join(", ") +
              " would leave the remote library, but was not deleted here.");
          }
          lost.forEach(function (entry) { missed.add(entry.id); });
          // Another client published first, or this library lacks entries: drop
          // the ETag so the next attempt downloads and merges the manifest.
          state.lastEtag = "";
          state.remoteBlobs = Array.from(known);
          return attempt(count + 1);
        });
      }

      return attempt(1).then(function () {
        if (report.canceled) return report;
        state.syncedAt = Date.now();
        persist();
        return report;
      });
    }

    /* Removes remote blobs that no manifest references any more (deleted entries
     * whose tombstone-covered blobs linger). Only blobs this client knows it saw
     * or uploaded are candidates, blobs referenced by the remote or the local
     * manifest are never touched, and blobs younger than `minAgeMs` are kept so
     * another browser's in-flight publish cannot lose a blob it just uploaded.
     * Resolves to {deleted, young}. */
    function collectGarbage(gcOptions) {
      const minAgeMs = gcOptions && Number.isFinite(gcOptions.minAgeMs) ? gcOptions.minAgeMs : GC_MIN_AGE_MS;
      const report = { deleted: 0, young: 0 };
      return Promise.all([client.getFile(MANIFEST_FILE, ""), localManifest()]).then(function (both) {
        if (both[0].status !== "ok") return report;
        let remoteManifest;
        try {
          remoteManifest = JSON.parse(new TextDecoder().decode(both[0].bytes));
          packageApi.validateManifest(remoteManifest);
        } catch (err) {
          throw remoteError("bad-manifest", "The remote library.json is not valid: " + (err && err.message ? err.message : err));
        }
        // An emptied manifest without deletion records is damage, not intent.
        if (isBlank(remoteManifest)) return report;
        const referenced = new Set(blobsOf(remoteManifest).keys());
        blobsOf(both[1]).forEach(function (blob, sha) { referenced.add(sha); });
        const gone = new Set();
        let chain = Promise.resolve();
        state.remoteBlobs.forEach(function (sha) {
          if (referenced.has(sha)) return;
          // The blob type is not recorded for unreferenced hashes: try both.
          BLOB_TYPES.forEach(function (type) {
            const path = BLOB_DIR + sha + "." + type;
            chain = chain.then(function () {
              return client.head(path).then(function (info) {
                if (info.status !== "ok") return null;
                if (info.lastModified && Date.now() - info.lastModified < minAgeMs) {
                  report.young++;
                  return null;
                }
                return client.deleteFile(path).then(function (existed) {
                  if (existed) report.deleted++;
                  gone.add(sha);
                });
              });
            });
          });
        });
        return chain.then(function () {
          if (gone.size) {
            state.remoteBlobs = state.remoteBlobs.filter(function (sha) { return !gone.has(sha); });
            persist();
          }
          return report;
        });
      });
    }

    return {
      sync: sync,
      collectGarbage: collectGarbage,
      /* Creates blobs/ when the library repository is first used. */
      prepare: function () { return client.mkcol(BLOB_DIR); },
      checkRemote: function () { return window.PCE_STRemoteWorkspace.hasRemoteChanged(client, MANIFEST_FILE, state); },
      getState: function () { return Object.assign({}, state); },
    };
  }

  window.PCE_STRemoteLibrary = { createSync: createSync, MANIFEST_FILE: MANIFEST_FILE };
})();
