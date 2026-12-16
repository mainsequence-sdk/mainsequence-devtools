# Node.js for host plugins

The Codex and Claude Desktop plugins run their entry points through
`runtime/mainsequence-node.sh`, so nobody has to install Node.js before installing a plugin.
The launcher is a POSIX `sh` script exported by this package as
`@dev-mainsequence/devtools/runtime/mainsequence-node.sh`; each plugin copies it into its
own build.

```sh
sh mainsequence-node.sh <script.js> [args...]   # run the script on a suitable Node
sh mainsequence-node.sh --prepare               # make sure a Node is ready, print its path
```

## Which Node it uses

1. `MAINSEQUENCE_NODE`: a Node executable to use, or `private` for MainSequence's own copy
   only. A path that is not Node 22 or newer is refused, not replaced.
2. MainSequence's own copy, once it has been downloaded.
3. A Node 22 or newer already on the machine: `PATH` first, then Homebrew, `/usr/local`,
   `/usr/bin`, Volta, nvm, fnm, asdf, mise and n. Apps started from the Dock often lack the
   shell's `PATH`, so these locations are checked directly.
4. The official Node.js build for the machine, downloaded once.

## The download

The launcher downloads the Node.js LTS release pinned in the script from
`https://nodejs.org/dist` (or `MAINSEQUENCE_NODE_MIRROR`), about 30 MB, and keeps it only if
its SHA-256 matches the hash pinned in the script for that platform. It keeps just
`bin/node`:

- macOS: `~/Library/Application Support/MainSequenceCLI/runtime/<release>/node`
- Linux: `~/.config/mainsequence/runtime/<release>/node`

Both plugins share that copy; when both start at once, each downloads and the last rename
wins with the same file. A download that fails, does not match or is stopped leaves
nothing behind, and the script does not run. A launcher stopped on its own, without the
processes it started, lets its download finish for the next start. On macOS the binary is the Node.js project's signed
build. Builds exist for macOS (Apple silicon and Intel) and Linux (x64 and arm64, glibc).
On other machines, such as Alpine Linux, install Node 22 or newer yourself.

Messages go to stderr. Stdin, stdout and the exit code belong to the script, because
plugin workers and MCP servers talk over them.

## Moving to a newer Node.js

Change `NODE_VERSION` and the eight hashes in `pinned()` to the values in that release's
`SHASUMS256.txt`. `tests/node-launcher.test.cjs` checks that every platform has a pinned
hash; run it with `MAINSEQUENCE_TEST_NODE_DOWNLOAD=1` to download the release and run on it.
