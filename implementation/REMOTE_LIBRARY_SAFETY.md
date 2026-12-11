# Protecting the remote library from being wiped

Remote sync keeps one index file and the payloads that it names:

```text
<WebDAV folder>/
├── library.json                the index: names, folders, revisions, blob hashes
├── library.bak.json            the index that the last publish replaced
├── library.<day>.bak.json      the index that the first publish of that day replaced
├── blobs/<sha256>.<type>       immutable payloads
├── workspace.pcest             "mounted disks only" scope: one package
├── workspace.bak.pcest         the package that the last publish replaced
└── workspace.<day>.bak.pcest   the package that the first publish of that day replaced
```

The index is the only thing that gives the blobs a meaning. If it is lost, the
library cannot be used, although every blob is still on the server.

## 1. Symptom

- `library.json` is suddenly a valid but empty manifest (or `workspace.pcest` holds
  no disks).
- The blobs are still on the server.
- A new browser connects and shows nothing. That browser is where the damage is
  **seen**, not where it was done.

## 2. Cause

The local library loads from IndexedDB in the background. `getManifest` did not wait
for it. While the library loads, "not read yet" and "empty" look the same.

```mermaid
sequenceDiagram
    participant DB as IndexedDB
    participant App as Browser (synced before)
    participant S as Server
    App->>DB: start loading
    App->>App: reconnect and sync
    App->>App: getManifest() returns 0 entries
    App->>S: GET library.json (If-None-Match last ETag)
    S-->>App: 304 not modified
    App->>App: 0 entries differs from the last sync, so "local changes"
    App->>S: PUT empty library.json (If-Match last ETag)
    S-->>App: accepted
    DB-->>App: loaded, too late
```

The same end result happens when the load fails, or when the library data is cleared
but the sync settings (in `localStorage`) stay. The ETag preconditions do **not** help:
the browser holds the correct ETag. They protect against two writers at the same time,
not against a writer with wrong content.

## 3. The protection: independent layers

Each layer covers a failure of the others. Keep all of them.

### Layer 1: never describe a library that is not loaded

`getManifest` and `exportPackage` (and so the workspace package) wait for one shared
load promise, and for the floppies to be mounted again (`restoreMounts` ejects them
first). They fail if the load failed. Every error path of the load sets that failure.
A browser with no IndexedDB at all (the in-memory mode) is not a failed load.

If a floppy cannot be mounted again at startup, the workspace package fails too,
because it would leave the disk out. Mounting or ejecting a floppy by hand ends this.

### Layer 2: a browser with no data never publishes over the remote

"Blank" means no entries **and** no deletion records: nothing was deleted on purpose.
A blank browser downloads the remote without `If-None-Match` and merges it. In the
mounted-disks scope it does not publish after the merge.

A user who deletes everything, or ejects every floppy, still has deletion records or
entries, so that change reaches the server.

### Layer 3: back up before replacing

The **old** index (or package) is copied before the write. An empty one is never
copied over a backup. If the backup fails, nothing is published.

There are two copies: the `.bak` file is replaced on each publish, so two bad
publishes in a row destroy it. The daily copy survives that.

### Layer 4: cleanup does not trust an empty index

"Delete unused remote files" does nothing when the remote index is blank. Without
this, a wipe that can be repaired becomes permanent.

### Layer 5: an entry only leaves the index with a deletion record

Layer 2 only sees a completely empty library. Before a publish, the index on the
server is compared with the new one, entry by entry. If an entry would disappear with
no deletion record and no redundant copy, nothing is written. The sync downloads and
merges the server index, which brings the entry back. If the same entry is still
missing after that, the sync stops with an error that names it.

A "redundant copy" has all of the content and history, in the same folder, with the
same name. The merge (`planImport` with `keepCopies`) and this check use the **same
function**, `isRedundantCopy`. If the two do not agree, a browser can refuse to
publish forever.

This layer protects `library.json`. The workspace package has no deletion records, so
it only has layers 1, 2 and 3.

## 4. Where it is

| Layer | Where |
|---|---|
| 1 | `web/js/core/disk_library.js`: `init`, `whenLoaded`, `load`, `restoreMounts`, `getManifest`, `exportPackage` |
| 2 | `web/js/app/remote_library.js` and `remote_workspace.js`: `sync` |
| 3 | `remote_library.js`: `backupManifest`; `remote_workspace.js`: `backupWorkspace` |
| 4 | `remote_library.js`: `collectGarbage` |
| 5 | `remote_library.js`: `lostEntries`, `publish`, `sync`; `web/js/core/library_package.js`: `isRedundantCopy`, `planImport` |
| Tests | `tests/library/remote_library_safety.test.js` |

## 5. Recovering a wiped library

1. **Do not run "Delete unused remote files".**
2. Reload or close every browser that runs the old code, or one of them can wipe the
   library again.
3. Restore, in this order of preference:
   - a backup (`library.bak.json` or a daily copy): upload it as `library.json`
     (for the other scope, `workspace.bak.pcest` as `workspace.pcest`);
   - the server's own file versions (Nextcloud keeps them if enabled);
   - a browser that still has the data: make a small change and sync.

If a restored index names blobs that were deleted since, sync reports them as missing.
A browser that still has those files must add them again.

## 6. What this does not cover

- **Losses inside an entry.** A revision or a folder record that was skipped without
  an error is not detected.
- **Entries that were never published** and cannot be read have no remote copy.
- **Old deletion records.** They are dropped after 90 days. A deletion that was not
  published in that time is undone by layer 5: the entry comes back.
- **Old backups.** Daily copies are never removed, and cleanup does not read them, so
  it can delete a blob that only an old copy names.
- **Server loss.** The backups are next to the original.

The failure was reproduced with the test WebDAV server and a simulated IndexedDB. It
was not seen live in a browser with PCE_ST.
