// Hard disks on the WebDAV server, by hand only: the hard-disk panel uploads a disk into
// harddisks/ inside the remote-sync folder, lists that folder and brings a disk back.
// Unlike the floppy library there is no automatic sync, manifest or merge: a disk on the
// server is just a file with the disk's name.
//
// It uses the WebDAV client of remote_workspace.js (the one remote sync is connected with):
// MKCOL to create the folder, HEAD + PUT with If-None-Match / If-Match so that a file is only
// replaced after the user said yes, and only if nobody changed it meanwhile, and PROPFIND to
// list the folder.
(function (root) {
  "use strict";

  const FOLDER = "harddisks/";
  const MAX_ATTEMPTS = 3;

  function fail(code, message) {
    const RemoteError = root.PCE_STRemoteWorkspace && root.PCE_STRemoteWorkspace.RemoteError;
    const err = RemoteError ? new RemoteError(code, message) : new Error(message);
    err.code = code;
    return err;
  }

  function pathOf(name) { return FOLDER + encodeURIComponent(String(name)); }

  /* The disks in harddisks/, sorted by name: [{name, size, lastModified}]. A server
   * without the folder has none. */
  async function list(client) {
    const entries = await client.list(FOLDER);
    if (!entries) return [];
    return entries.filter(function (e) { return !e.folder; }).map(function (e) {
      return { name: e.name, size: e.size, lastModified: e.lastModified };
    }).sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
  }

  /* Uploads a disk as harddisks/<name>. When the server already has a file with that name,
   * options.confirmOverwrite({name, size, lastModified}) decides (true/false, or a promise).
   * Resolves to {status: "created" | "replaced" | "canceled"}; rejects with code "changed"
   * when the file changed on the server while the user was deciding. */
  async function upload(client, name, bytes, options) {
    const confirmOverwrite = options && options.confirmOverwrite;
    const target = pathOf(name);
    await client.mkcol(FOLDER);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const existing = await client.head(target);
      if (existing.status === "missing") {
        const created = await client.putFile(target, bytes, { ifNoneMatch: "*" }, { skipEtag: true });
        if (created.status === "ok") return { status: "created" };
        continue;   // somebody created it meanwhile: ask about overwriting it
      }
      const accepted = typeof confirmOverwrite === "function" &&
        await confirmOverwrite({ name: String(name), size: existing.size, lastModified: existing.lastModified });
      if (!accepted) return { status: "canceled" };
      const replaced = await client.putFile(target, bytes, existing.etag ? { ifMatch: existing.etag } : null, { skipEtag: true });
      if (replaced.status === "ok") return { status: "replaced" };
      throw fail("changed", name + " changed on the server while you were deciding; it was not overwritten. Try again.");
    }
    throw fail("busy", name + " keeps changing on the server; try again in a moment.");
  }

  /* The bytes of harddisks/<name>; rejects with code "missing" when it is not there. */
  async function download(client, name) {
    const file = await client.getFile(pathOf(name), "", { requireEtag: false });
    if (file.status !== "ok") throw fail("missing", name + " is not on the server any more.");
    return file.bytes;
  }

  root.PCE_STHardDiskRemote = { FOLDER: FOLDER, list: list, upload: upload, download: download };
})(typeof window !== "undefined" ? window : globalThis);
