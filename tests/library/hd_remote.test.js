/* global __dirname, console, process, require */
// Hard disks on the WebDAV server (web/js/app/hd_remote.js): upload by hand into
// harddisks/, ask before overwriting, list the folder (PROPFIND) and bring a disk back.
// Runs against the in-process WebDAV server of remote_test_support.js.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadContext, startServer } = require("./remote_test_support.js");

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

const context = loadContext();
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "..", "web", "js", "app", "hd_remote.js"), "utf8"),
  context, { filename: "hd_remote.js" });
const Workspace = context.window.PCE_STRemoteWorkspace;
const HdRemote = context.window.PCE_STHardDiskRemote;

function image(fill, size) { return new Uint8Array(size || 2048).fill(fill); }
function clientFor(remote, password) {
  return Workspace.createClient({ url: remote.url, user: "leo", password: password || "secret" });
}
async function withServer(fn) {
  const remote = await startServer();
  try { await fn(remote); } finally { remote.server.close(); }
}
// Arrays built inside the vm context have another prototype: compare plain copies.
function plain(value) { return JSON.parse(JSON.stringify(value)); }
function never() { throw new Error("confirmOverwrite must not be called"); }

// ---- PROPFIND answers ----

test("a Nextcloud-style multistatus is read: files only, names decoded, the folder itself left out", function () {
  const xml = '<?xml version="1.0"?>\n' +
    '<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns">' +
    '<d:response><d:href>/remote.php/dav/files/leo/PCE_ST/harddisks/</d:href>' +
    '<d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype>' +
    '<d:getlastmodified>Thu, 03 Dec 2026 10:00:00 GMT</d:getlastmodified></d:prop>' +
    '<d:status>HTTP/1.1 200 OK</d:status></d:propstat>' +
    '<d:propstat><d:prop><d:getcontentlength/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>' +
    '<d:response><d:href>/remote.php/dav/files/leo/PCE_ST/harddisks/Games%20%26%20tools.img</d:href>' +
    '<d:propstat><d:prop><d:resourcetype/><d:getcontentlength>16777216</d:getcontentlength>' +
    '<d:getlastmodified>Fri, 04 Dec 2026 09:30:00 GMT</d:getlastmodified>' +
    '<d:getetag>&quot;abc123&quot;</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>' +
    '<d:response><d:href>/remote.php/dav/files/leo/PCE_ST/harddisks/old/</d:href>' +
    '<d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>' +
    '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>' +
    '</d:multistatus>';

  const entries = Workspace.parseMultistatus(xml, "https://cloud.example.org/remote.php/dav/files/leo/PCE_ST/harddisks/");

  assert.deepEqual(plain(entries), [
    { name: "Games & tools.img", folder: false, size: 16777216, lastModified: Date.UTC(2026, 11, 4, 9, 30), etag: "\"abc123\"" },
    { name: "old", folder: true, size: 0, lastModified: 0, etag: "" },
  ]);
});

test("a multistatus with the default namespace, absolute hrefs and an upper-case prefix is read too", function () {
  const noPrefix = '<multistatus xmlns="DAV:"><response><href>https://h.example/dav/hd/</href>' +
    '<propstat><prop><resourcetype><collection/></resourcetype></prop></propstat></response>' +
    '<response><href>https://h.example/dav/hd/A.img</href><propstat><prop><getcontentlength>1024</getcontentlength>' +
    '</prop></propstat></response></multistatus>';
  const upper = '<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/hd/B%2B.img</D:href><D:propstat><D:prop>' +
    '<D:getcontentlength>512</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>';

  const a = Workspace.parseMultistatus(noPrefix, "https://h.example/dav/hd/");
  const b = Workspace.parseMultistatus(upper, "https://h.example/dav/hd/");

  assert.deepEqual(plain(a.map(function (e) { return [e.name, e.size, e.folder]; })), [["A.img", 1024, false]]);
  assert.deepEqual(plain(b.map(function (e) { return [e.name, e.size, e.folder]; })), [["B+.img", 512, false]]);
});

test("a multistatus with no responses is an empty list", function () {
  const entries = Workspace.parseMultistatus('<d:multistatus xmlns:d="DAV:"></d:multistatus>', "https://h.example/x/");

  assert.equal(entries.length, 0);
});

// ---- listing ----

test("listing a server without harddisks/ gives an empty list", async function () {
  await withServer(async function (remote) {
    const list = await HdRemote.list(clientFor(remote));

    assert.equal(list.length, 0);
  });
});

test("the list has the uploaded disks with their sizes, sorted by name, without subfolders", async function () {
  await withServer(async function (remote) {
    const client = clientFor(remote);
    await HdRemote.upload(client, "Work.img", image(1, 4096), { confirmOverwrite: never });
    await HdRemote.upload(client, "Games.img", image(2, 1024), { confirmOverwrite: never });
    remote.dirs.add("harddisks/backup/");

    const list = await HdRemote.list(client);

    assert.deepEqual(plain(list.map(function (e) { return [e.name, e.size]; })), [["Games.img", 1024], ["Work.img", 4096]]);
    assert.ok(list.every(function (e) { return e.lastModified > 0; }), "each disk carries its date");
  });
});

// ---- upload ----

test("uploading a new disk creates harddisks/ and stores the exact bytes without asking", async function () {
  await withServer(async function (remote) {
    const bytes = image(7);

    const result = await HdRemote.upload(clientFor(remote), "Work.img", bytes, { confirmOverwrite: never });

    assert.equal(result.status, "created");
    assert.equal(remote.dirs.has("harddisks/"), true);
    assert.deepEqual(new Uint8Array(remote.files.get("harddisks/Work.img").body), bytes);
  });
});

test("a name with spaces, # and % reaches the server unchanged", async function () {
  await withServer(async function (remote) {
    await HdRemote.upload(clientFor(remote), "My #1 disk 100%.img", image(3), { confirmOverwrite: never });

    assert.deepEqual(Array.from(remote.files.keys()), ["harddisks/My #1 disk 100%.img"]);
  });
});

test("uploading over an existing file asks, and accepting replaces it", async function () {
  await withServer(async function (remote) {
    const client = clientFor(remote);
    await HdRemote.upload(client, "Work.img", image(1), { confirmOverwrite: never });
    const asked = [];

    const result = await HdRemote.upload(client, "Work.img", image(2, 4096), {
      confirmOverwrite: function (info) { asked.push(info.name, info.size); return true; },
    });

    assert.equal(result.status, "replaced");
    assert.deepEqual(asked, ["Work.img", 2048]);
    assert.deepEqual(new Uint8Array(remote.files.get("harddisks/Work.img").body), image(2, 4096));
  });
});

test("declining the overwrite leaves the server untouched", async function () {
  await withServer(async function (remote) {
    const client = clientFor(remote);
    await HdRemote.upload(client, "Work.img", image(1), { confirmOverwrite: never });
    const putsBefore = remote.stats.puts;

    const result = await HdRemote.upload(client, "Work.img", image(2), { confirmOverwrite: function () { return false; } });

    assert.equal(result.status, "canceled");
    assert.equal(remote.stats.puts, putsBefore);
    assert.deepEqual(new Uint8Array(remote.files.get("harddisks/Work.img").body), image(1));
  });
});

test("a file changed on the server while the user was asked is not overwritten", async function () {
  await withServer(async function (remote) {
    const client = clientFor(remote);
    await HdRemote.upload(client, "Work.img", image(1), { confirmOverwrite: never });

    const attempt = HdRemote.upload(client, "Work.img", image(2), {
      confirmOverwrite: function () {
        // Another browser uploads meanwhile.
        return HdRemote.upload(clientFor(remote), "Work.img", image(9), { confirmOverwrite: function () { return true; } })
          .then(function () { return true; });
      },
    });

    await assert.rejects(attempt, function (err) { return err.code === "changed"; });
    assert.deepEqual(new Uint8Array(remote.files.get("harddisks/Work.img").body), image(9));
  });
});

test("a wrong password is reported as an authentication error", async function () {
  await withServer(async function (remote) {
    await assert.rejects(HdRemote.upload(clientFor(remote, "wrong"), "Work.img", image(1), { confirmOverwrite: never }),
      function (err) { return err.code === "auth"; });
    await assert.rejects(HdRemote.list(clientFor(remote, "wrong")), function (err) { return err.code === "auth"; });
  });
});

// ---- download ----

test("a disk on the server is brought back byte for byte", async function () {
  await withServer(async function (remote) {
    const client = clientFor(remote);
    await HdRemote.upload(client, "My #1 disk.img", image(5, 4096), { confirmOverwrite: never });

    const bytes = await HdRemote.download(client, "My #1 disk.img");

    assert.deepEqual(bytes, image(5, 4096));
  });
});

test("downloading a disk that is not on the server fails with code missing", async function () {
  await withServer(async function (remote) {
    await assert.rejects(HdRemote.download(clientFor(remote), "Nope.img"), function (err) { return err.code === "missing"; });
  });
});

(async function main() {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); } catch (err) { failed++; console.error("FAIL - " + t.name + "\n" + (err && err.stack ? err.stack : err)); }
  }
  if (failed) { console.error(failed + " test(s) failed"); process.exit(1); }
  console.log("hd_remote.test.js passed (" + tests.length + " tests)");
})();
