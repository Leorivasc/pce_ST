# Where scripts/build-core.sh does its work. Sourced by it and by
# tests/library/build_script.test.js; it only defines functions.
#
# Why this exists (NOTES.md, finding 38): on a Windows machine, WSL sees the Windows drive
# through /mnt/c. On one of the development machines, a file that has just been renamed
# there stays invisible for a few milliseconds (stat/open answer "No such file or
# directory"); most likely a security product's file-system filter. emcc's last step,
# llvm-objcopy, writes a temporary file, renames it over the .wasm and opens it at once,
# so every link on /mnt/c failed, starting with configure's "C compiler cannot create
# executables". WSL's own disk is not affected, so on WSL with the project on /mnt/* the
# build runs there and only the two output files are copied back into build/out/.

# Succeeds when running inside WSL.
pce_st_is_wsl() {
  [[ -n ${WSL_DISTRO_NAME:-} ]] || grep -qi microsoft /proc/version 2>/dev/null
}

# pce_st_work_dir PROJECT_DIR IS_WSL  ->  prints the work directory.
#   PCE_ST_BUILD_DIR set:          that directory (relative to PROJECT_DIR if not absolute);
#   WSL and PROJECT_DIR in /mnt/*:  ${XDG_CACHE_HOME:-~/.cache}/pce_st_build/<name>-<id>,
#                                   one per checkout (id = checksum of its path);
#   otherwise:                      PROJECT_DIR/build (as before).
pce_st_work_dir() {
  local project=$1 wsl=$2
  if [[ -n ${PCE_ST_BUILD_DIR:-} ]]; then
    case $PCE_ST_BUILD_DIR in
      /*) printf '%s\n' "$PCE_ST_BUILD_DIR" ;;
      *) printf '%s\n' "$project/$PCE_ST_BUILD_DIR" ;;
    esac
    return 0
  fi
  if [[ $wsl == 1 && $project == /mnt/* ]]; then
    local id
    id=$(printf '%s' "$project" | cksum | cut -d' ' -f1)
    printf '%s\n' "${XDG_CACHE_HOME:-$HOME/.cache}/pce_st_build/$(basename "$project")-$id"
    return 0
  fi
  printf '%s\n' "$project/build"
}
