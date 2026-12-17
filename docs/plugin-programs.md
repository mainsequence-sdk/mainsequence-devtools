# Plugin programs

The Codex and Claude Desktop plugins run without Node.js installed. Each plugin release builds
a **program** for every platform it supports: the plugin's code and Node.js in one executable.
A machine with no Node.js 22 or newer downloads the program for its platform once per plugin
version. A machine that has Node.js 22 or newer runs the plugin's code on it and downloads
nothing.

## The launcher

Plugins start their entry points through the launcher, exported by this package under
`@dev-mainsequence/devtools/runtime/`. Each plugin copies it into its own `runtime/` folder:

- `mainsequence-run.sh`, a POSIX `sh` script for macOS and Linux;
- `mainsequence-run.ps1`, for Windows PowerShell 5.1 and later, which gets ready and prints its
  choice;
- `mainsequence-run.cmd`, for Windows, which runs the entry point, so a host can start it with no
  shell. It looks for a Node.js and for the installed program itself and starts
  `mainsequence-run.ps1` only when it finds neither, to look further or download the program: Windows
  PowerShell takes a few hundred milliseconds to start. The script imports the modules it uses by
  path, because finding them took 10 to 25 seconds in the few variables some hosts give a plugin
  (Codex gives its MCP servers no `PSModulePath`).

```sh
sh runtime/mainsequence-run.sh <entry.js> [args...]            # run the entry point
sh runtime/mainsequence-run.sh --prepare <entry.js>            # get ready, print "node <path>" or "program <path>"
```

```bat
runtime\mainsequence-run.cmd <entry.js> [args...]
powershell -NoProfile -ExecutionPolicy Bypass -File runtime\mainsequence-run.ps1 --prepare <entry.js>
```

An entry point given as a relative path is relative to the working directory.

What runs, in order:

1. `MAINSEQUENCE_NODE`: a Node.js 22 or newer to use (`program` skips to 3). A path that is not
   Node.js 22 or newer is refused, not replaced.
2. A Node.js 22 or newer already on the machine: `PATH` first, then Homebrew, `/usr/local`,
   `/usr/bin`, Volta, nvm, fnm, asdf, mise and n. Apps started from the Dock often lack the
   shell's `PATH`, so these locations are checked directly. On Windows: `PATH`, then the
   Node.js installer's folders, nvm-windows, Volta, fnm and Scoop.
3. The plugin's program for this version and machine, named in the plugin's
   `runtime/program.txt`.

The program is downloaded from the plugin's GitHub release for that version (or
`MAINSEQUENCE_PROGRAM_MIRROR`), about 30 MB as `.tar.xz` (45 MB as `.tar.gz` on Linux without
`xz`, about 30 MB as `.zip` on Windows), and kept only if its SHA-256 matches the one pinned in `program.txt` and it runs on the
machine. When it does not run, the launcher's message gives the program's own first error line,
such as a missing library:

- macOS: `~/Library/Application Support/MainSequenceCLI/programs/<name>-v<version>-<platform>/`
- Linux: `~/.config/mainsequence/programs/<name>-v<version>-<platform>/`
- Windows: `%APPDATA%\MainSequenceCLI\programs\<name>-v<version>-<platform>\`

A program of another version is removed once unused for two weeks. A download that fails,
does not match or is stopped leaves nothing behind. Programs exist for macOS (Apple silicon
and Intel), Linux (x64 and arm64, glibc) and Windows (x64 and arm64); other machines need
Node.js 22 or newer.

The launcher tells the code where the plugin is in `MAINSEQUENCE_PLUGIN_ROOT`, since a program
does not live in the plugin's folder. Messages go to stderr; stdin, stdout and the exit code
belong to the entry point, because plugin workers and MCP servers talk over them.

## Building a program

`@dev-mainsequence/devtools/program/build.cjs` builds the program for the machine it runs on:

1. bundles the plugin's program entry into one file with esbuild;
2. builds it into the official Node.js pinned in `build.cjs` for that platform (checked against
   its SHA-256) as a [single executable application](https://nodejs.org/api/single-executable-applications.html).
   On macOS that is Node.js 26, which builds it itself (`--build-sea`); the program is signed ad hoc.
   On Windows it is Node.js 26 with `--build-sea` too; the program is not signed.
   On Linux it is Node.js 24, with the program injected by postject;
3. on Linux, checks that the program needs only the libraries every glibc system has (`ldd`);
4. runs it once with no Node.js on `PATH`;
5. packs `<name>-v<version>-<platform>.tar.xz` and `.tar.gz`, or `.zip` on Windows (`archivesFor()`).

A plugin's release runs it on each platform's own GitHub runner (`macos-26`, `macos-26-intel`,
`ubuntu-24.04`, `ubuntu-24.04-arm`, `windows-latest`, `windows-11-arm`), then `programManifest()` writes `runtime/program.txt`
with every archive's SHA-256, and the archives are attached to the release.

A program entry calls `runProgramRole()` first: inside a program it starts the shared HTTP
worker as the program itself (`createSharedTransport` starts it that way) and answers the
launcher's version check. Code that reads the plugin's files uses `pluginRoot()`.

## Moving to a newer Node.js

Change a platform's version and hash in `NODE` in `program/build.cjs` to the values in that
release's `SHASUMS256.txt`, and stay on LTS lines. On macOS, keep a Node.js that has `--build-sea`
(26 and later): injecting the program with postject breaks Intel Mac builds, which then fail to
start. On Linux, the build stops if the program needs a library that not every glibc system has.
Node.js 26's Linux builds need `libatomic.so.1`, which minimal systems and containers lack, so
Linux stays on Node.js 24. `tests/program-launcher.test.cjs` covers the launcher, and
`tests/program-launcher-windows.test.cjs` the Windows one; run them with
`MAINSEQUENCE_TEST_PROGRAM_BUILD=1` to build a real program on this machine and run it through
the launcher.
