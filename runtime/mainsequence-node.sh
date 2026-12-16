#!/bin/sh
# Runs a MainSequence entry point on Node.js 22 or newer, so nobody has to install Node first.
#
#   mainsequence-node.sh <script.js> [args...]   run the script with a suitable Node
#   mainsequence-node.sh --prepare               make sure a Node is ready, then print its path
#
# Which Node, in order:
#   1. MAINSEQUENCE_NODE: a Node executable, or "private" for MainSequence's own copy only;
#   2. MainSequence's own copy, if it was downloaded before;
#   3. a Node 22+ already on this machine: PATH, Homebrew, /usr/local, Volta, nvm, fnm, asdf, mise, n;
#   4. the official Node.js build, downloaded once from nodejs.org (or MAINSEQUENCE_NODE_MIRROR)
#      and kept only if its SHA-256 matches the one pinned below.
# Messages go to stderr. Stdout and stdin belong to the script: workers and MCP servers speak there.
set -eu

NODE_VERSION=v24.24.0
MIN_MAJOR=22

say() { printf 'MainSequence: %s\n' "$*" >&2; }
fail() { say "$*"; exit 127; }

: "${HOME:?MainSequence needs HOME to find its Node.js runtime}"
case "$(uname -s)" in
  Darwin) state="$HOME/Library/Application Support/MainSequenceCLI" ;;
  *) state="$HOME/.config/mainsequence" ;;
esac

# The official build for this machine, by the names nodejs.org uses.
platform() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) echo darwin-arm64 ;;
    Darwin-x86_64) echo darwin-x64 ;;
    Linux-x86_64) echo linux-x64 ;;
    Linux-aarch64 | Linux-arm64) echo linux-arm64 ;;
    *) return 1 ;;
  esac
}

# SHA-256 of each archive, from https://nodejs.org/dist/v24.24.0/SHASUMS256.txt.
pinned() {
  case "$1.$2" in
    darwin-arm64.tar.xz) echo b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960 ;;
    darwin-arm64.tar.gz) echo a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
    darwin-x64.tar.xz) echo 9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862 ;;
    darwin-x64.tar.gz) echo 584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
    linux-x64.tar.xz) echo e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 ;;
    linux-x64.tar.gz) echo dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
    linux-arm64.tar.xz) echo 1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31 ;;
    linux-arm64.tar.gz) echo b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
    *) return 1 ;;
  esac
}

# A Node executable that runs here and is new enough. It never reads the script's stdin.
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

fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 2 --connect-timeout 20 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else say "neither curl nor wget is available to download Node.js."; return 1
  fi
}

sha256() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  else openssl dgst -sha256 -r "$1" | cut -d ' ' -f 1
  fi
}

# Downloads the official build once, checks it against the pinned SHA-256 and keeps only bin/node.
download() {
  plat=$1
  if [ "$(uname -s)" = Darwin ] || command -v xz >/dev/null 2>&1; then ext=tar.xz; unpack=-xJf; else ext=tar.gz; unpack=-xzf; fi
  expected=$(pinned "$plat" "$ext") || fail "no pinned Node.js build for $plat."
  name="node-$NODE_VERSION-$plat"
  mirror=${MAINSEQUENCE_NODE_MIRROR:-https://nodejs.org/dist}
  url="${mirror%/}/$NODE_VERSION/$name.$ext"
  mkdir -p "$state/runtime"
  # A download stopped by a kill leaves its folder: clear those over an hour old, and this one if stopped.
  find "$state/runtime" -maxdepth 1 -name '.download.*' -mmin +60 -exec rm -rf {} + 2>/dev/null || :
  work=$(mktemp -d "$state/runtime/.download.XXXXXX")
  trap 'rm -rf "$work"; exit 129' HUP; trap 'rm -rf "$work"; exit 130' INT; trap 'rm -rf "$work"; exit 143' TERM
  say "downloading Node.js $NODE_VERSION for $plat from $url (once, about 30 MB)…"
  if ! fetch "$url" "$work/$name.$ext"; then
    rm -rf "$work"; fail "could not download Node.js from $url. Check the connection, or install Node.js $MIN_MAJOR or newer."
  fi
  actual=$(sha256 "$work/$name.$ext")
  if [ "$actual" != "$expected" ]; then
    rm -rf "$work"; fail "the downloaded Node.js did not match its pinned SHA-256 and was discarded."
  fi
  if ! tar "$unpack" "$work/$name.$ext" -C "$work" "$name/bin/node"; then
    rm -rf "$work"; fail "could not unpack the downloaded Node.js."
  fi
  mkdir -p "$state/runtime/$name"
  # A rename on one file system: a session downloading at the same time ends with the same file.
  mv -f "$work/$name/bin/node" "$state/runtime/$name/node"
  rm -rf "$work"; trap - HUP INT TERM
}

choose() {
  if [ -n "${MAINSEQUENCE_NODE:-}" ] && [ "$MAINSEQUENCE_NODE" != private ]; then
    if usable "$MAINSEQUENCE_NODE"; then echo "$MAINSEQUENCE_NODE"; return 0; fi
    fail "MAINSEQUENCE_NODE is $MAINSEQUENCE_NODE, which is not Node.js $MIN_MAJOR or newer."
  fi
  plat=$(platform) || plat=
  own=
  if [ -n "$plat" ]; then
    own="$state/runtime/node-$NODE_VERSION-$plat/node"
    if usable "$own"; then echo "$own"; return 0; fi
  fi
  if [ "${MAINSEQUENCE_NODE:-}" != private ] && installed; then return 0; fi
  [ -n "$plat" ] || fail "this machine ($(uname -s) $(uname -m)) has no Node.js $MIN_MAJOR or newer, and there is no official Node.js build to download for it. Install Node.js $MIN_MAJOR or newer."
  download "$plat"
  usable "$own" || fail "the downloaded Node.js does not run on this machine. Install Node.js $MIN_MAJOR or newer."
  echo "$own"
}

node=$(choose)
if [ "${1:-}" = --prepare ]; then printf '%s\n' "$node"; exit 0; fi
[ $# -ge 1 ] || fail "usage: mainsequence-node.sh <script.js> [args...] | --prepare"
exec "$node" "$@"
