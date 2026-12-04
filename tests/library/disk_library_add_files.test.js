/* global __dirname, console, process, require, setTimeout, clearTimeout */
// Adding files to a floppy of the disk library (addFilesToFloppy in web/js/core/disk_library.js),
// with the drives mocked and the real image code (st_image.js). The library runs in a vm
// context, so its arrays are copied with Array.from before deep comparisons.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const CORE = path.join(__dirname, "..", "..", "web", "js", "core");
const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

function loadWindow() {
  const context = {
    console: console, setTimeout: setTimeout, clearTimeout: clearTimeout, Promise: Promise,
    Uint8Array: Uint8Array, ArrayBuffer: ArrayBuffer, DataView: DataView, Date: Date, Math: Math,
    Object: Object, String: String, Number: Number, Boolean: Boolean, Array: Array,
    TextEncoder: TextEncoder, TextDecoder: TextDecoder, Map: Map, Set: Set, Error: Error,
  };
  context.window = context;
  context.self = context;
  vm.createContext(context);
  ["library_archive.js", "library_package.js", "st_image.js", "disk_library.js"].forEach(function (file) {
    vm.runInContext(fs.readFileSync(path.join(CORE, file), "utf8"), context, { filename: file });
  });
  return context.window;
}

// A library whose two drives are mocks; `events` records ejects and inserts in order.
async function setup() {
  const window = loadWindow();
  const drives = new Map();
  const events = [];
  let nextIndex = 0;
  const library = window.PCE_STDiskLibrary.createApi().create({
    mountDisk: function (bytes, name, slot) {
      const imageIndex = nextIndex++;
      drives.set(slot, { imageIndex: imageIndex, bytes: new Uint8Array(bytes) });
      events.push("insert" + slot);
      return { imageIndex: imageIndex, deviceSlot: slot };
    },
    unmountDisk: function (slot) { drives.delete(slot); events.push("eject" + slot); },
    getDiskImageBytes: function (imageIndex) {
      for (const d of drives.values()) if (d.imageIndex === imageIndex) return d.bytes;
      return null;
    },
  });
  await library.init();
  await library.restoreMounts();
  return { window: window, library: library, drives: drives, events: events, image: window.PCE_STImage };
}

function names(image, bytes) {
  return Array.from(image.verify(new Uint8Array(bytes)).files, function (f) { return f.path; }).sort();
}
async function stored(env, id) {
  return new Uint8Array((await env.library.downloadFile(id)).buffer);
}
const text = function (s) { return new Uint8Array(Buffer.from(s)); };

test("files added to a floppy that is not in a drive become a new revision", async function () {
  const env = await setup();
  const floppy = await env.library.addFile("WORK.ST", env.image.createFloppy({ label: "WORK" }));

  const result = await env.library.addFilesToFloppy(floppy.id, [{ name: "GAME/RUN.PRG", data: text("run") }, { name: "README.TXT", data: text("hi") }]);

  assert.deepEqual(Array.from(result.added), ["GAME/RUN.PRG", "README.TXT"]);
  assert.deepEqual(Array.from(result.replaced), []);
  assert.equal(result.info.mountedSlot, -1);
  assert.deepEqual(names(env.image, await stored(env, floppy.id)), ["GAME/RUN.PRG", "README.TXT"]);
  assert.equal(env.library.listRevisions(floppy.id).length, 2, "the floppy before and after");
  assert.deepEqual(env.events, [], "no drive was touched");
});

test("a floppy in a drive is ejected, written and put back in the same drive", async function () {
  const env = await setup();
  const floppy = await env.library.addFile("WORK.ST", env.image.createFloppy({}));
  await env.library.mountFile(floppy.id, 1);
  env.events.length = 0;

  const result = await env.library.addFilesToFloppy(floppy.id, [{ name: "NEW.TXT", data: text("new") }]);

  assert.deepEqual(env.events, ["eject1", "insert1"]);
  assert.equal(result.info.mountedSlot, 1);
  assert.deepEqual(names(env.image, env.drives.get(1).bytes), ["NEW.TXT"], "the drive holds the new image");
});

test("the guest's changes to a floppy in a drive are kept under the added files", async function () {
  const env = await setup();
  const floppy = await env.library.addFile("WORK.ST", env.image.createFloppy({}));
  await env.library.mountFile(floppy.id, 0);
  // The guest writes a file the library has not saved yet.
  const drive = env.drives.get(0);
  drive.bytes = env.image.addFiles(drive.bytes, [{ name: "GUEST.TXT", data: text("guest") }]).bytes;

  await env.library.addFilesToFloppy(floppy.id, [{ name: "NEW.TXT", data: text("new") }]);

  assert.deepEqual(names(env.image, await stored(env, floppy.id)), ["GUEST.TXT", "NEW.TXT"]);
  assert.deepEqual(names(env.image, env.drives.get(0).bytes), ["GUEST.TXT", "NEW.TXT"]);
});

test("when adding fails, the floppy goes back into its drive unchanged and the error keeps its code", async function () {
  const env = await setup();
  const original = env.image.createFloppy({});
  const floppy = await env.library.addFile("WORK.ST", original);
  await env.library.mountFile(floppy.id, 0);
  env.events.length = 0;

  await assert.rejects(env.library.addFilesToFloppy(floppy.id, [{ name: "BIG.BIN", data: new Uint8Array(800 * 1024) }]), { code: "no_space" });

  assert.deepEqual(env.events, ["eject0", "insert0"]);
  assert.deepEqual(env.drives.get(0).bytes, original);
  assert.equal(env.library.listRevisions(floppy.id).length, 1, "no revision was added");
});

test("a file that exists is refused without replace and replaced with it", async function () {
  const env = await setup();
  const floppy = await env.library.addFile("WORK.ST", env.image.createFloppy({ files: [{ name: "A.TXT", data: text("old") }] }));

  await assert.rejects(env.library.addFilesToFloppy(floppy.id, [{ name: "A.TXT", data: text("new") }]), function (err) { assert.equal(err.code, "exists"); assert.deepEqual(Array.from(err.conflicts), ["A.TXT"]); return true; });
  const result = await env.library.addFilesToFloppy(floppy.id, [{ name: "A.TXT", data: text("new") }], { replace: true });

  assert.deepEqual(Array.from(result.replaced), ["A.TXT"]);
  const volume = env.image.openVolume(await stored(env, floppy.id));
  assert.equal(Buffer.from(volume.read(volume.list(0)[0])).toString(), "new");
});

test("files go into a folder of the floppy given by its cluster", async function () {
  const env = await setup();
  const floppy = await env.library.addFile("WORK.ST", env.image.createFloppy({ files: [{ name: "DOCS/A.TXT", data: text("a") }] }));
  const docs = env.image.openVolume(await stored(env, floppy.id)).list(0)[0];

  await env.library.addFilesToFloppy(floppy.id, [{ name: "B.TXT", data: text("b") }], { folder: docs.cluster });

  assert.deepEqual(names(env.image, await stored(env, floppy.id)), ["DOCS/A.TXT", "DOCS/B.TXT"]);
});

test("only .st floppies take files: a program and a missing entry are refused", async function () {
  const env = await setup();
  const program = await env.library.addFile("GAME.PRG", new Uint8Array([0x60, 0x1a, 0, 0]));

  await assert.rejects(env.library.addFilesToFloppy(program.id, [{ name: "A.TXT", data: text("a") }]), { code: "not_st" });
  await assert.rejects(env.library.addFilesToFloppy("nope", [{ name: "A.TXT", data: text("a") }]), /not found/);
});

(async function main() {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); } catch (err) { failed++; console.error("FAIL - " + t.name + "\n" + (err && err.stack ? err.stack : err)); }
  }
  if (failed) { console.error(failed + " test(s) failed"); process.exit(1); }
  console.log("disk_library_add_files.test.js passed (" + tests.length + " tests)");
})();
