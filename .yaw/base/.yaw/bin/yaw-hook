#!/bin/sh
# YAW hook shim (ADR-0006), written by YAW to .yaw/bin/yaw-hook; agents run it as `sh .yaw/bin/yaw-hook ...`.
# It finds the kit and runs `yaw hook "$@"` in the project root. It fails open: without Node or the
# kit (or when anything fails) it exits 0, so the agent session is never affected. Hooks often run with a
# smaller PATH than the user's shell: without `node` on PATH the shim looks in ~/.local/bin and the nvm default
# (T-091); if it still finds none it warns once per SessionStart hook (stderr, and a systemMessage for the user
# on Claude Code and Codex) instead of silently disabling every hook, the security guards included.
# Shell builtins only until node runs, so a broken PATH cannot print errors.
# `--compress` entries (T-053) read the payload first (cat and wc, errors dropped): below 1 KiB almost nothing
# can be shortened (the metadata alone is about 700 bytes), so the shim exits without starting Node. The bound
# is on the whole payload, which includes tool input and metadata, never on the output alone.
compress=0
for a in "$@"; do [ "$a" = --compress ] && compress=1; done
if [ "$compress" = 1 ]; then
  payload=$(cat 2>/dev/null)
  size=$(printf '%s' "$payload" | LC_ALL=C wc -c 2>/dev/null) || exit 0
  [ "$((size + 0))" -ge 1024 ] || exit 0
fi
case "$0" in */*) here=${0%/*} ;; *) here=. ;; esac
root=$(CDPATH='' cd -- "$here/../.." 2>/dev/null && pwd) || exit 0
if [ -f "$root/.yaw/lib/bin/yaw" ]; then
  kit="$root/.yaw/lib"
else
  kit="${YAW_KIT:-$HOME/.yaw/kit}"
fi
if ! command -v node >/dev/null 2>&1; then
  [ -x "$HOME/.local/bin/node" ] && PATH="$HOME/.local/bin:$PATH"
  if ! command -v node >/dev/null 2>&1; then
    nvm_dir=${NVM_DIR:-$HOME/.nvm}
    v=
    [ -f "$nvm_dir/alias/default" ] && read -r v < "$nvm_dir/alias/default" 2>/dev/null
    n=0
    # an alias name (lts/*, node) points at another alias file; a version number ends the chain
    while [ -n "$v" ] && [ "$n" -lt 4 ]; do
      case "$v" in [0-9]* | v[0-9]*) break ;; esac
      w=
      [ -f "$nvm_dir/alias/$v" ] && read -r w < "$nvm_dir/alias/$v" 2>/dev/null
      v=$w
      n=$((n + 1))
    done
    v=${v#v}
    found=
    if [ -n "$v" ]; then
      # exact version or any release of that prefix (22 -> v22.*); the last glob match wins
      for d in "$nvm_dir/versions/node/v$v" "$nvm_dir/versions/node/v$v".*; do
        [ -x "$d/bin/node" ] && found=$d/bin
      done
    fi
    [ -n "$found" ] && PATH="$found:$PATH"
  fi
fi
if ! command -v node >/dev/null 2>&1; then
  msg="YAW hooks are off: node was not found on PATH, in ~/.local/bin or in the nvm default. Install Node or put it on the PATH of the agent's environment."
  case "$1" in
    SessionStart)
      printf '%s\n' "$msg" >&2
      agent=
      prev=
      for a in "$@"; do [ "$prev" = --agent ] && agent=$a; prev=$a; done
      case "$agent" in copilot) ;; *) printf '{"systemMessage":"%s"}\n' "$msg" ;; esac
      ;;
  esac
  exit 0
fi
[ -f "$kit/bin/yaw" ] || exit 0
cd "$root" || exit 0
# stderr is dropped and the exit code forced to 0, so even a Node that cannot load the kit stays silent.
if [ "$compress" = 1 ]; then
  [ -f "$kit/core/hooks/compress.js" ] || exit 0
  printf '%s' "$payload" | node --no-warnings "$kit/core/hooks/compress.js" "$@" 2>/dev/null
else
  node --no-warnings "$kit/bin/yaw" hook "$@" 2>/dev/null
fi
exit 0
