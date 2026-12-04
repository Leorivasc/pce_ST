/* global __dirname, console, process, require */
// scripts/build-core.sh and scripts/build_dirs.sh: where the build does its work, and that
// build/out/ only changes when a build succeeds (NOTES.md, finding 38).
//
// The decision is tested through build_dirs.sh's functions. The whole script is run in a
// temporary copy of the project with a fake PCE tree (its configure succeeds or fails on
// demand) and a fake emcc/emconfigure that only write their output files, so no real
// compiler is needed and the real build/out/ is never touched. Needs bash, GNU make and
// python3 (Linux or WSL, like the build itself).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

// Runs `pce_st_work_dir project wsl` with the given environment variables only.
function workDir(project, wsl, env) {
  const script = 'source "$1"; pce_st_work_dir "$2" "$3"';
  const result = spawnSync("bash", ["-c", script, "bash", path.join(ROOT, "scripts", "build_dirs.sh"), project, wsl ? "1" : "0"],
    { env: Object.assign({ PATH: process.env.PATH, HOME: "/home/dev" }, env), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// ---- where the work happens ----

test("on Linux the work directory is the project's build/, as before", function () {
  assert.equal(workDir("/home/dev/pce_ST", false), "/home/dev/pce_ST/build");
});

test("on WSL with the project inside WSL the work directory is the project's build/", function () {
  assert.equal(workDir("/home/dev/pce_ST", true), "/home/dev/pce_ST/build");
});

test("on Linux a project under /mnt (a mounted disk, not Windows) keeps build/", function () {
  assert.equal(workDir("/mnt/data/pce_ST", false), "/mnt/data/pce_ST/build");
});

test("on WSL with the project on a Windows drive the work goes to WSL's cache, one directory per checkout", function () {
  const a = workDir("/mnt/c/Users/dev/GIT/pce_ST", true, { XDG_CACHE_HOME: "/home/dev/cache" });
  const again = workDir("/mnt/c/Users/dev/GIT/pce_ST", true, { XDG_CACHE_HOME: "/home/dev/cache" });
  const other = workDir("/mnt/d/work/pce_ST", true, { XDG_CACHE_HOME: "/home/dev/cache" });

  assert.match(a, /^\/home\/dev\/cache\/pce_st_build\/pce_ST-\d+$/);
  assert.equal(again, a, "the same checkout always gets the same directory");
  assert.match(other, /^\/home\/dev\/cache\/pce_st_build\/pce_ST-\d+$/);
  assert.notEqual(other, a, "two checkouts do not share one");
});

test("without XDG_CACHE_HOME the WSL work directory is under ~/.cache", function () {
  assert.match(workDir("/mnt/c/pce_ST", true), /^\/home\/dev\/\.cache\/pce_st_build\/pce_ST-\d+$/);
});

test("PCE_ST_BUILD_DIR chooses the work directory: absolute as it is, relative to the project", function () {
  assert.equal(workDir("/mnt/c/pce_ST", true, { PCE_ST_BUILD_DIR: "/tmp/w" }), "/tmp/w");
  assert.equal(workDir("/mnt/c/pce_ST", true, { PCE_ST_BUILD_DIR: "build" }), "/mnt/c/pce_ST/build");
  assert.equal(workDir("/home/dev/pce_ST", false, { PCE_ST_BUILD_DIR: "other" }), "/home/dev/pce_ST/other");
});

test("WSL is recognized from WSL_DISTRO_NAME", function () {
  const result = spawnSync("bash", ["-c", 'source "$1"; pce_st_is_wsl', "bash", path.join(ROOT, "scripts", "build_dirs.sh")],
    { env: { PATH: process.env.PATH, WSL_DISTRO_NAME: "Ubuntu" } });

  assert.equal(result.status, 0);
});

// ---- the whole script, with a fake toolchain ----

function write(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: mode || 0o644 });
}

// A temporary project (the real scripts, a stub glue file, an old core in build/out/), a fake
// PCE tree and a fake toolchain. Returns the paths and a runner.
function fakeProject() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pce_st_build_test-"));
  const project = path.join(tmp, "proj");
  for (const name of ["build-core.sh", "build_dirs.sh"]) {
    write(path.join(project, "scripts", name), fs.readFileSync(path.join(ROOT, "scripts", name), "utf8"), 0o755);
  }
  write(path.join(project, "core", "st_glue.c"), "int pce_st_version(void) { return 1; }\n");
  write(path.join(project, "build", "out", "pce_st_core.js"), "OLD CORE\n");
  write(path.join(project, "build", "out", "pce_st_core.wasm"), "OLD WASM\n");

  const pce = path.join(tmp, "pce");
  write(path.join(pce, "configure"), '#!/bin/sh\n[ -z "$FAKE_CONFIGURE_FAILS" ] || { echo "configure: error: C compiler cannot create executables"; exit 77; }\nexit 0\n', 0o755);
  write(path.join(pce, "src", "arch", "atarist", "st.c"), "");
  write(path.join(pce, "src", "include", "pcedeps.h"), "");
  write(path.join(pce, "Makefile"), "PCE_ATARIST_OBJ = src/arch/atarist/st.o src/arch/atarist/main.o\nPCE_ATARIST_OBJ_EXT =\nall:\n\t@true\n");

  const bin = path.join(tmp, "bin");
  write(path.join(bin, "emconfigure"), '#!/bin/sh\nexec "$@"\n', 0o755);
  write(path.join(bin, "emcc"), [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "emcc (fake) 0.0"; exit 0; fi',
    'out=""; prev=""',
    'for a in "$@"; do [ "$prev" = "-o" ] && out=$a; prev=$a; done',
    '[ -n "$out" ] || exit 0',
    'echo "NEW CORE" > "$out"',
    'case $out in *.js) echo "NEW WASM" > "${out%.js}.wasm";; esac',
    "",
  ].join("\n"), 0o755);

  return {
    tmp: tmp,
    project: project,
    out: path.join(project, "build", "out"),
    work: path.join(tmp, "work"),
    run: function (env) {
      return spawnSync("bash", [path.join(project, "scripts", "build-core.sh")], {
        env: Object.assign({ PATH: bin + ":" + process.env.PATH, HOME: tmp, PCE_SRC: pce, JOBS: "1" }, env),
        encoding: "utf8",
      });
    },
    cleanup: function () { fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

test("a successful build works in the chosen directory and copies only the core into build/out/", function () {
  const p = fakeProject();
  try {
    const result = p.run({ PCE_ST_BUILD_DIR: p.work });

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(fs.readFileSync(path.join(p.out, "pce_st_core.js"), "utf8"), "NEW CORE\n");
    assert.equal(fs.readFileSync(path.join(p.out, "pce_st_core.wasm"), "utf8"), "NEW WASM\n");
    assert.equal(fs.existsSync(path.join(p.work, "pce-src", "configure")), true, "PCE is copied into the work directory");
    assert.equal(fs.existsSync(path.join(p.work, "configure.log")), true, "the logs are in the work directory");
    assert.deepEqual(fs.readdirSync(path.join(p.project, "build")), ["out"], "nothing else is written into the project's build/");
  } finally { p.cleanup(); }
});

test("a failed build leaves the previous core in build/out/", function () {
  const p = fakeProject();
  try {
    const result = p.run({ PCE_ST_BUILD_DIR: p.work, FAKE_CONFIGURE_FAILS: "1" });

    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /C compiler cannot create executables/);
    assert.equal(fs.readFileSync(path.join(p.out, "pce_st_core.js"), "utf8"), "OLD CORE\n");
    assert.equal(fs.readFileSync(path.join(p.out, "pce_st_core.wasm"), "utf8"), "OLD WASM\n");
  } finally { p.cleanup(); }
});

test("without PCE_ST_BUILD_DIR on Linux the build works in the project's build/, as before", function () {
  const p = fakeProject();
  try {
    const result = p.run({ WSL_DISTRO_NAME: "" });

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(fs.readFileSync(path.join(p.out, "pce_st_core.js"), "utf8"), "NEW CORE\n");
    assert.equal(fs.existsSync(path.join(p.project, "build", "pce-src", "configure")), true);
  } finally { p.cleanup(); }
});

(function main() {
  let failed = 0;
  for (const t of tests) {
    try { t.fn(); } catch (err) { failed++; console.error("FAIL - " + t.name + "\n" + (err && err.stack ? err.stack : err)); }
  }
  if (failed) { console.error(failed + " test(s) failed"); process.exit(1); }
  console.log("build_script.test.js passed (" + tests.length + " tests)");
})();
