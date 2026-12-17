#!/bin/sh
# Runs a MainSequence plugin's entry point, so nobody has to install Node.js first.
#   mainsequence-run.sh <entry.js> [args...]     run the entry point
#   mainsequence-run.sh --prepare <entry.js>     get ready (downloading if needed), then print "node <path>" or "program <path>"
# The plugin is the folder above this script's. What runs, in order:
# 1. MAINSEQUENCE_NODE: a Node.js 22 or newer to run the entry point on ("program" skips to 3).
# 2. A Node.js 22 or newer already on this machine (PATH, Homebrew, /usr/local, Volta, nvm, fnm, asdf,
#    mise, n): it runs the entry point and nothing is downloaded.
# 3. MainSequence's program for this plugin version and machine: the same code with Node.js inside,
#    named with its SHA-256 in runtime/program.txt, downloaded once from the plugin's GitHub release
#    (or MAINSEQUENCE_PROGRAM_MIRROR) and kept only if the hash matches.
# Messages go to stderr. Stdin, stdout and the exit code belong to the entry point.
set -eu
MIN_MAJOR=22
say() { printf 'MainSequence: %s\n' "$*" >&2; }
fail() { say "$*"; exit 127; }

: "${HOME:?MainSequence needs HOME}"
case "$(uname -s)" in
  Darwin) state="$HOME/Library/Application Support/MainSequenceCLI" ;;
  *) state="$HOME/.config/mainsequence" ;;
esac
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(dirname -- "$here")
manifest="$here/program.txt"

platform() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) echo darwin-arm64 ;;
    Darwin-x86_64) echo darwin-x64 ;;
    Linux-x86_64) echo linux-x64 ;;
    Linux-aarch64 | Linux-arm64) echo linux-arm64 ;;
    *) return 1 ;;
  esac
}

# A Node executable that runs here and is new enough. It never reads the entry point's stdin.
usable() {
  [ -n "$1" ] && [ -f "$1" ] && [ -x "$1" ] &&
    "$1" -e "process.exit(Number(process.versions.node.split('.')[0]) >= $MIN_MAJOR ? 0 : 1)" </dev/null >/dev/null 2>&1
}

# A Node 22+ the person already has. Apps started from the Dock often lack the shell's PATH,
# so the usual install locations are checked too.
installed() {
  if found=$(command -v node 2>/dev/null) && usable "$found"; then echo "$found"; return 0; fi
  for candidate in "$HOME/.volta/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin/node \
    "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \
    "$HOME"/.fnm/node-versions/*/installation/bin/node \
    "$HOME"/.asdf/installs/nodejs/*/bin/node \
    "$HOME"/.local/share/mise/installs/node/*/bin/node \
    "$HOME"/.n/bin/node; do
    if usable "$candidate"; then echo "$candidate"; return 0; fi
  done
  return 1
}

# program.txt, written by the plugin's release: "name <name>", "version <x.y.z>", "url <release>",
# and "sha256 <platform>.<tar.xz|tar.gz> <hex>" for each archive.
field() { sed -n "s/^$1 //p" "$manifest" | head -n 1; }
pinned() { awk -v archive="$1" '$1 == "sha256" && $2 == archive { print $3; exit }' "$manifest"; }

fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 2 --connect-timeout 20 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else say "neither curl nor wget is available to download MainSequence."; return 1
  fi
}

sha256() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  else openssl dgst -sha256 -r "$1" | cut -d ' ' -f 1
  fi
}

# Prints the program's path, downloading it once for this version and machine.
program() {
  install="Install Node.js $MIN_MAJOR or newer"
  [ -f "$manifest" ] || fail "this machine has no Node.js $MIN_MAJOR or newer, and this build of the plugin comes without MainSequence's program. $install."
  plat=$(platform) || fail "this machine ($(uname -s) $(uname -m)) has no Node.js $MIN_MAJOR or newer, and MainSequence has no program for it. $install."
  name=$(field name); version=$(field version); base=$(field url)
  case "$name" in '' | *[!a-z0-9-]*) fail "program.txt names no valid program." ;; esac
  case "$version" in '' | *[!0-9a-z.-]*) fail "program.txt names no valid version." ;; esac
  folder="$name-v$version-$plat"
  dir="$state/programs/$folder"
  exe="$dir/$name"
  if [ ! -x "$exe" ]; then download; fi
  touch "$dir" 2>/dev/null || :
  echo "$exe"
}

download() {
  if [ "$(uname -s)" = Darwin ] || command -v xz >/dev/null 2>&1; then ext=tar.xz; unpack=-xJf; size=30; else ext=tar.gz; unpack=-xzf; size=45; fi
  expected=$(pinned "$plat.$ext")
  [ -n "$expected" ] || fail "program.txt pins no MainSequence program for $plat."
  mirror=${MAINSEQUENCE_PROGRAM_MIRROR:-$base}
  url="${mirror%/}/$folder.$ext"
  mkdir -p "$state/programs"
  # A download stopped by a kill leaves its folder: clear those over an hour old. Programs of other
  # versions go once unused for two weeks; a chat still running one keeps its open file.
  find "$state/programs" -maxdepth 1 -name '.download.*' -mmin +60 -exec rm -rf {} + 2>/dev/null || :
  find "$state/programs" -maxdepth 1 -name "$name-v*" ! -name "$folder" -mtime +14 -exec rm -rf {} + 2>/dev/null || :
  work=$(mktemp -d "$state/programs/.download.XXXXXX")
  trap 'rm -rf "$work"; exit 129' HUP; trap 'rm -rf "$work"; exit 130' INT; trap 'rm -rf "$work"; exit 143' TERM
  say "downloading MainSequence $version for $plat from $url (once for this version, about $size MB)…"
  if ! fetch "$url" "$work/$folder.$ext"; then
    rm -rf "$work"; fail "could not download MainSequence from $url. Check the connection, or install Node.js $MIN_MAJOR or newer."
  fi
  if [ "$(sha256 "$work/$folder.$ext")" != "$expected" ]; then
    rm -rf "$work"; fail "the downloaded MainSequence program did not match its pinned SHA-256 and was discarded."
  fi
  if ! tar "$unpack" "$work/$folder.$ext" -C "$work" "$folder/$name"; then
    rm -rf "$work"; fail "could not unpack the downloaded MainSequence program."
  fi
  printed=$("$work/$folder/$name" --mainsequence-version </dev/null 2>"$work/error") || :
  if [ "$printed" != "$version" ]; then
    # The program's first line of errors says why, for example a library this machine lacks.
    reason=$(head -n 1 "$work/error") || :
    rm -rf "$work"; fail "the downloaded MainSequence program does not run on this machine${reason:+ ($reason)}. Install Node.js $MIN_MAJOR or newer."
  fi
  mkdir -p "$dir"
  # A rename on one file system: a session downloading at the same time ends with the same file.
  mv -f "$work/$folder/$name" "$exe"
  rm -rf "$work"; trap - HUP INT TERM
}

choose() {
  if [ -n "${MAINSEQUENCE_NODE:-}" ] && [ "$MAINSEQUENCE_NODE" != program ]; then
    usable "$MAINSEQUENCE_NODE" || fail "MAINSEQUENCE_NODE is $MAINSEQUENCE_NODE, which is not Node.js $MIN_MAJOR or newer."
    echo "node $MAINSEQUENCE_NODE"; return
  fi
  if [ "${MAINSEQUENCE_NODE:-}" != program ] && found=$(installed); then echo "node $found"; return; fi
  # An assignment, so a program that could not be got ready stops here with its status.
  exe=$(program) || exit $?
  echo "program $exe"
}

prepare=
if [ "${1:-}" = --prepare ]; then prepare=1; shift; fi
[ $# -ge 1 ] || fail "usage: mainsequence-run.sh [--prepare] <entry.js> [args...]"
entry=$1; shift
choice=$(choose)
kind=${choice%% *}; path=${choice#* }
if [ -n "$prepare" ]; then printf '%s\n' "$choice"; exit 0; fi
export MAINSEQUENCE_PLUGIN_ROOT="$root"
if [ "$kind" = node ]; then exec "$path" "$entry" "$@"; fi
# A program holds every entry point of its plugin and runs the one named first.
exec "$path" "$(basename -- "$entry" .js)" "$@"
