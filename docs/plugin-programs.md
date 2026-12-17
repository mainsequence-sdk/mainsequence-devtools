# Plugin programs

The Codex and Claude Desktop plugins run without Node.js installed. Each plugin release builds
a **program** for every platform it supports: the plugin's code and Node.js in one executable.
A machine with no Node.js 22 or newer downloads the program for its platform once per plugin
version. A machine that has Node.js 22 or newer runs the plugin's code on it and downloads
nothing.

## The launcher

Plugins start their entry points through `runtime/mainsequence-run.sh`, a POSIX `sh` script
exported by this package as `@dev-mainsequence/devtools/runtime/mainsequence-run.sh`. Each
plugin copies it into its own `runtime/` folder.

```sh
sh runtime/mainsequence-run.sh <entry.js> [args...]            # run the entry point
sh runtime/mainsequence-run.sh --prepare <entry.js>            # get ready, print "node <path>" or "program <path>"
```

What runs, in order:

1. `MAINSEQUENCE_NODE`: a Node.js 22 or newer to use (`program` skips to 3). A path that is not
   Node.js 22 or newer is refused, not replaced.
2. A Node.js 22 or newer already on the machine: `PATH` first, then Homebrew, `/usr/local`,
   `/usr/bin`, Volta, nvm, fnm, asdf, mise and n. Apps started from the Dock often lack the
   shell's `PATH`, so these locations are checked directly.
3. The plugin's program for this version and machine, named in the plugin's
   `runtime/program.txt`.

The program is downloaded from the plugin's GitHub release for that version (or
`MAINSEQUENCE_PROGRAM_MIRROR`), about 25 MB as `.tar.xz` (40 MB as `.tar.gz` on Linux without
`xz`), and kept only if its SHA-256 matches the one pinned in `program.txt` and it runs on the
machine:

- macOS: `~/Library/Application Support/MainSequenceCLI/programs/<name>-v<version>-<platform>/`
- Linux: `~/.config/mainsequence/programs/<name>-v<version>-<platform>/`

A program of another version is removed once unused for two weeks. A download that fails,
does not match or is stopped leaves nothing behind. Programs exist for macOS (Apple silicon
and Intel) and Linux (x64 and arm64, glibc); other machines need Node.js 22 or newer.

The launcher tells the code where the plugin is in `MAINSEQUENCE_PLUGIN_ROOT`, since a program
does not live in the plugin's folder. Messages go to stderr; stdin, stdout and the exit code
belong to the entry point, because plugin workers and MCP servers talk over them.

## Building a program

`@dev-mainsequence/devtools/program/build.cjs` builds the program for the machine it runs on:

1. bundles the plugin's program entry into one file with esbuild;
2. builds it into the official Node.js pinned in `build.cjs` (checked against its SHA-256)
   as a [single executable application](https://nodejs.org/api/single-executable-applications.html),
   with that Node.js's own `--build-sea`, and signs it ad hoc on macOS;
3. runs it once with no Node.js on `PATH`;
4. packs `<name>-v<version>-<platform>.tar.xz` and `.tar.gz`.

A plugin's release runs it on each platform's own GitHub runner (`macos-26`, `macos-26-intel`,
`ubuntu-24.04`, `ubuntu-24.04-arm`), then `programManifest()` writes `runtime/program.txt`
with every archive's SHA-256, and the archives are attached to the release.

A program entry calls `runProgramRole()` first: inside a program it starts the shared HTTP
worker as the program itself (`createSharedTransport` starts it that way) and answers the
launcher's version check. Code that reads the plugin's files uses `pluginRoot()`.

## Moving to a newer Node.js

Change `NODE_VERSION` and the four hashes in `program/build.cjs` to the values in that release's
`SHASUMS256.txt`. Stay on an LTS line that has `--build-sea` (Node.js 26 and later): injecting
the program with postject breaks Intel Mac builds, which then fail to start. `tests/program-launcher.test.cjs` covers the launcher; run it with
`MAINSEQUENCE_TEST_PROGRAM_BUILD=1` to build a real program on this machine and run it through
the launcher.
