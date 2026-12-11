/* global Buffer, console, process, require, setTimeout */

// Guards against losing the remote library (implementation/REMOTE_LIBRARY_SAFETY.md):
// no export while the local library is loading or unreadable, no publish over the
// remote from a browser with no data, backups, and no entry leaves without a
// deletion record. `--only=<part of a name>` runs a single test.
const assert = require("node:assert/strict");
const { loadContext, startServer, makeBrowser } = require("./remote_test_support.js");

const context = loadContext();
context.console = { error: function () {}, log: console.log };
const tests = [];
function test(name, run) { tests.push({ name: name, run: run }); }

function disk(seed) {
  return new Uint8Array(16).fill(seed);
}

// Just enough IndexedDB to keep data between libraries, hold the load back or make it fail.
function fakeIndexedDb() {
  const stores = new Map();
  const control = { delay: 0, fail: false };
  function later(run, ms) { setTimeout(run, ms || 0); }
  function request(read, ms) {
    const req = {};
    later(function () { req.result = read(); if (req.onsuccess) req.onsuccess({ target: req }); }, ms);
    return req;
  }
  const db = {
    objectStoreNames: { contains: function (name) { return stores.has(name); } },
    createObjectStore: function (name) { stores.set(name, new Map()); },
    transaction: function () {
      const tx = {
        objectStore: function (name) {
          const store = stores.get(name);
          return {
            getAll: function () { return request(function () { return Array.from(store.values()); }, control.delay); },
            get: function (key) { return request(function () { return store.get(key); }); },
            put: function (value) { store.set(value.id === undefined ? value.key : value.id, value); return {}; },
            delete: function (key) { store.delete(key); return {}; },
          };
        },
      };
      later(function () { if (tx.oncomplete) tx.oncomplete(); }, 5);
      return tx;
    },
  };
  control.open = function () {
    const req = {};
    later(function () {
      if (control.fail) {
        req.error = new Error("fake open failure");
        req.onerror();
        return;
      }
      if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: db } });
      req.onsuccess({ target: { result: db } });
    });
    return req;
  };
  return control;
}

// A library on `storage` (none: in memory). `init` is left to the caller.
function openLibrary(storage, mountDisk) {
  context.indexedDB = storage;
  return context.window.PCE_STDiskLibrary.createApi().create({
    mountDisk: mountDisk || function (bytes, name, slot) { return { imageIndex: slot, deviceSlot: slot }; },
    unmountDisk: function () {},
    getDiskImageBytes: function () { return null; },
  });
}

// A new browser: its library starts empty, in memory.
function freshBrowser() {
  context.indexedDB = undefined;
  return makeBrowser(context);
}

async function connect(remote) {
  const client = context.window.PCE_STRemoteWorkspace.createClient(
    { url: remote.url, user: "leo", password: "secret" });
  await client.connect();
  return client;
}

// One "browser": its sync state survives between coordinators, like localStorage.
function browser(factory, client, library, state) {
  const holder = { state: state || {} };
  holder.sync = function (otherLibrary, options) {
    return factory.createSync({
      client: client, library: otherLibrary || library, state: holder.state,
      save: function (saved) { holder.state = saved; },
    }).sync(options);
  };
  holder.cleanup = function () {
    return factory.createSync({ client: client, library: library, state: holder.state }).collectGarbage({ minAgeMs: 0 });
  };
  return holder;
}

async function withRemote(run) {
  const remote = await startServer();
  try {
    const client = await connect(remote);
    await client.mkcol("blobs/");
    await run(remote, client);
  } finally {
    remote.server.close();
  }
}

function readJson(remote, name) {
  return JSON.parse(remote.files.get(name).body.toString());
}

function names(remote, name) {
  return readJson(remote, name || "library.json").library.map(function (e) { return e.name; }).sort();
}

function blobCount(remote) {
  return Array.from(remote.files.keys()).filter(function (name) { return name.startsWith("blobs/"); }).length;
}

function dailyCopies(remote, pattern) {
  return Array.from(remote.files.keys()).filter(function (name) { return pattern.test(name); });
}

async function workspaceNames(remote, name) {
  const body = remote.files.get(name || "workspace.pcest").body;
  const reader = openLibrary();
  const imported = await reader.inspectPackage(new Uint8Array(body).buffer);
  return Array.from(imported.entries, function (e) { return e.manifest.name; }).sort();
}

// A synchronized browser with two disks in storage that can be held back or broken.
async function synced(client) {
  const storage = fakeIndexedDb();
  const library = openLibrary(storage);
  await library.init();
  const one = await library.addFile("ONE.ST", disk(1));
  await library.addFile("TWO.ST", disk(2));
  const me = browser(context.window.PCE_STRemoteLibrary, client, library);
  await me.sync();
  return { storage: storage, library: library, me: me, one: one };
}

test("a manifest requested while the library loads waits for it", async function () {
  await withRemote(async function (remote, client) {
    const a = await synced(client);
    a.storage.delay = 50;
    const slow = openLibrary(a.storage);
    slow.init();
    assert.equal((await slow.getManifest()).library.length, 2);
  });
});

test("a library that could not be loaded is not exported as an empty one", async function () {
  const storage = fakeIndexedDb();
  storage.fail = true;
  const broken = openLibrary(storage);
  await broken.init();
  await assert.rejects(broken.getManifest(), /could not be loaded/);
  await assert.rejects(broken.exportPackage({}), /could not be loaded/);
  await assert.rejects(broken.exportWorkspacePackage({}), /could not be loaded/);
});

test("a sync during a slow load keeps the remote entries and blobs", async function () {
  await withRemote(async function (remote, client) {
    const a = await synced(client);
    a.storage.delay = 50;
    const slow = openLibrary(a.storage);
    slow.init();
    await a.me.sync(slow);
    assert.deepEqual(names(remote), ["ONE.ST", "TWO.ST"]);
  });
});

test("a browser that lost its library downloads it instead of publishing", async function () {
  await withRemote(async function (remote, client) {
    const a = await synced(client);
    const wiped = await freshBrowser();
    const report = await a.me.sync(wiped);
    assert.equal(report.downloaded, 2);
    assert.equal(wiped.listAllFiles().length, 2);
    assert.deepEqual(names(remote), ["ONE.ST", "TWO.ST"]);
  });
});

test("a browser that lost its library keeps the remote folders and deletion records", async function () {
  await withRemote(async function (remote, client) {
    const a = await synced(client);
    await a.library.createFolder("Games");
    for (const file of a.library.listAllFiles()) await a.library.deleteFile(file.id);
    await a.me.sync();

    await a.me.sync(await freshBrowser());

    const manifest = readJson(remote, "library.json");
    assert.deepEqual(manifest.folders.map(function (f) { return f.name; }).sort(), ["Games", "Library"]);
    assert.equal((manifest.tombstones || []).length, 2);
  });
});

test("deleting every entry on purpose still reaches the remote", async function () {
  await withRemote(async function (remote, client) {
    const a = await synced(client);
    for (const file of a.library.listAllFiles()) await a.library.deleteFile(file.id);
    await a.me.sync();
    assert.deepEqual(names(remote), []);
    assert.deepEqual(names(remote, "library.bak.json"), ["ONE.ST", "TWO.ST"]);
  });
});

test("each publish backs up the replaced manifest; the daily copy stays", async function () {
  await withRemote(async function (remote, client) {
    const library = await freshBrowser();
    const me = browser(context.window.PCE_STRemoteLibrary, client, library);
    await library.addFile("ONE.ST", disk(1));
    await me.sync();
    assert.equal(remote.files.has("library.bak.json"), false);

    await library.addFile("TWO.ST", disk(2));
    await me.sync();
    await library.addFile("THREE.ST", disk(3));
    await me.sync();

    const daily = dailyCopies(remote, /^library\.\d{4}-\d\d-\d\d\.bak\.json$/);
    assert.deepEqual(names(remote, "library.bak.json"), ["ONE.ST", "TWO.ST"]);
    assert.equal(daily.length, 1);
    assert.deepEqual(names(remote, daily[0]), ["ONE.ST"]);
  });
});

test("an emptied remote manifest allows no cleanup and does not replace the backup", async function () {
  await withRemote(async function (remote, client) {
    const a = await synced(client);
    await a.library.addFile("THREE.ST", disk(3));
    await a.me.sync();
    const empty = readJson(remote, "library.json");
    empty.library = [];
    remote.files.set("library.json", { body: Buffer.from(JSON.stringify(empty)), etag: "\"damaged\"", modified: Date.now() });

    const lost = browser(context.window.PCE_STRemoteLibrary, client, await freshBrowser(), a.me.state);
    assert.equal((await lost.cleanup()).deleted, 0);
    assert.equal(blobCount(remote), 3);

    const other = await freshBrowser();
    await other.addFile("FOUR.ST", disk(4));
    await browser(context.window.PCE_STRemoteLibrary, client, other).sync();
    assert.deepEqual(names(remote, "library.bak.json"), ["ONE.ST", "TWO.ST"]);
  });
});

test("the same disk in two folders survives a sync from a new browser", async function () {
  await withRemote(async function (remote, client) {
    const a = await freshBrowser();
    const games = await a.createFolder("Games");
    await a.addFile("DISK.ST", disk(7));
    await a.addFile("DISK.ST", disk(7), games.id);
    await browser(context.window.PCE_STRemoteLibrary, client, a).sync();

    const b = await freshBrowser();
    const me = browser(context.window.PCE_STRemoteLibrary, client, b);
    await me.sync();
    assert.equal(b.listAllFiles().length, 2);
    await b.addFile("OTHER.ST", disk(8));
    await me.sync();
    assert.deepEqual(names(remote), ["DISK.ST", "DISK.ST", "OTHER.ST"]);
  });
});

test("identical disks added on two browsers are still one entry", async function () {
  await withRemote(async function (remote, client) {
    const a = await freshBrowser();
    await a.addFile("DISK.ST", disk(7));
    await browser(context.window.PCE_STRemoteLibrary, client, a).sync();
    const b = await freshBrowser();
    await b.addFile("DISK.ST", disk(7));
    await browser(context.window.PCE_STRemoteLibrary, client, b).sync(undefined, { confirmMerge: function () { return true; } });
    assert.equal(b.listAllFiles().length, 1);
    assert.deepEqual(names(remote), ["DISK.ST"]);
  });
});

test("an entry that vanished without a deletion record comes back", async function () {
  await withRemote(async function (remote, client) {
    const a = await synced(client);
    await a.library.deleteFile(a.one.id);
    await a.library.purgeTrash(a.one.id);
    await a.library.dropTombstones([a.one.id]);
    await a.me.sync();
    assert.deepEqual(names(remote), ["ONE.ST", "TWO.ST"]);
    assert.equal(a.library.listAllFiles().length, 2);
  });
});

test("nothing is published when a missing entry cannot be brought back", async function () {
  await withRemote(async function (remote, client) {
    const a = await synced(client);
    const forgetful = Object.assign({}, a.library, {
      getManifest: function () {
        return a.library.getManifest().then(function (manifest) {
          manifest.library = manifest.library.filter(function (entry) { return entry.id !== a.one.id; });
          return manifest;
        });
      },
    });
    const puts = remote.stats.puts;
    await assert.rejects(a.me.sync(forgetful), /Nothing was published: ONE\.ST/);
    assert.deepEqual(names(remote), ["ONE.ST", "TWO.ST"]);
    assert.equal(remote.stats.puts, puts);
  });
});

// Mounted-disks scope (one workspace.pcest).
async function syncedWorkspace(client) {
  const storage = fakeIndexedDb();
  const library = openLibrary(storage);
  await library.init();
  await library.restoreMounts();
  const one = await library.addFile("ONE.ST", disk(1));
  await library.mountFile(one.id, 0);
  const me = browser(context.window.PCE_STRemoteWorkspace, client, library);
  await me.sync();
  return { storage: storage, library: library, me: me, one: one };
}

test("a workspace sync during startup waits for the load and the mounted disks", async function () {
  await withRemote(async function (remote, client) {
    const a = await syncedWorkspace(client);
    a.storage.delay = 50;
    const slow = openLibrary(a.storage);
    const started = slow.init().then(function () { return slow.restoreMounts(); });
    await a.me.sync(slow);
    await started;
    assert.deepEqual(await workspaceNames(remote), ["ONE.ST"]);
  });
});

test("a workspace is not published while the mounted disks could not be restored", async function () {
  await withRemote(async function (remote, client) {
    const a = await syncedWorkspace(client);
    const stuck = openLibrary(a.storage, function () { throw new Error("The machine is not ready"); });
    await stuck.init();
    await assert.rejects(stuck.restoreMounts(), /not ready/);
    await assert.rejects(a.me.sync(stuck), /could not be restored/);
    assert.deepEqual(await workspaceNames(remote), ["ONE.ST"]);
  });
});

test("a browser that lost its library does not publish an empty workspace", async function () {
  await withRemote(async function (remote, client) {
    const a = await syncedWorkspace(client);
    const wiped = await freshBrowser();
    const report = await a.me.sync(wiped);
    assert.equal(report.pushed, false);
    assert.equal(wiped.listAllFiles().length, 1);
    assert.deepEqual(await workspaceNames(remote), ["ONE.ST"]);
  });
});

test("ejecting every disk still publishes an empty workspace, with a backup", async function () {
  await withRemote(async function (remote, client) {
    const a = await syncedWorkspace(client);
    await a.library.unmountFile(a.one.id);
    await a.me.sync();
    const daily = dailyCopies(remote, /^workspace\.\d{4}-\d\d-\d\d\.bak\.pcest$/);
    assert.deepEqual(await workspaceNames(remote), []);
    assert.deepEqual(await workspaceNames(remote, "workspace.bak.pcest"), ["ONE.ST"]);
    assert.equal(daily.length, 1);
  });
});

test("the same disk in A: and B: reaches a new browser as two entries", async function () {
  await withRemote(async function (remote, client) {
    const a = await freshBrowser();
    const first = await a.addFile("DISK.ST", disk(7));
    const second = await a.addFile("COPY.ST", disk(7));
    await a.mountFile(first.id, 0);
    await a.mountFile(second.id, 1);
    await browser(context.window.PCE_STRemoteWorkspace, client, a).sync();
    const b = await freshBrowser();
    await browser(context.window.PCE_STRemoteWorkspace, client, b).sync();
    assert.deepEqual(Array.from(b.listFiles("root"), function (f) { return f.name + ":" + f.mountedSlot; }), ["COPY.ST:1", "DISK.ST:0"]);
  });
});

async function main() {
  const only = (process.argv.find(function (a) { return a.startsWith("--only="); }) || "").slice(7);
  let failed = 0;
  for (const item of tests.filter(function (t) { return t.name.includes(only); })) {
    try {
      await item.run();
      console.log("ok   " + item.name);
    } catch (err) {
      failed++;
      console.log("FAIL " + item.name + "\n     " + String(err.message).split("\n").slice(0, 6).join("\n     "));
    }
  }
  if (failed) {
    console.log(failed + " remote_library_safety test(s) failed");
    process.exit(1);
  }
  console.log("remote_library_safety tests passed");
}

main();
