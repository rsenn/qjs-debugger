# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A gdb-style source-level debugger for QuickJS (rsenn fork), written in JavaScript and running on QuickJS itself. Two frontends — an interactive terminal REPL and a native GUI (nanovg/glfw) — plus a DAP adapter for VS Code, all drive the engine's built-in debugger protocol over a pluggable transport. This directory is also a self-contained VS Code extension (`package.json` registers the `qjs` debug type; `extension.js` is its entry point).

There is no bundler, no test runner, no lint config, and no `npm install` step — the code runs directly on QuickJS, and JS here targets that engine, not Node.

`TODO.md`, `BUGS` and `ChangeLog` in the repo root are the roadmap, the known bugs and the history of changes. Check the first two for planned work and known issues; their rules are under "TODO.md, BUGS and ChangeLog".

## Building / running

This module doesn't build standalone; it's one piece of the top-level quickjs fork's CMake build (submodules: qjs-modules, qjs-glfw/qjs-nanovg, qjs-lws):

```
git clone --recurse-submodules https://github.com/rsenn/quickjs.git
cd quickjs
cmake -B build/native -DCMAKE_BUILD_TYPE=RelWithDebInfo -DBUILD_SHARED_LIBS=ON \
  -DMODULE_MODULES=ON -DMODULE_DEBUGGER=ON \
  -DMODULE_GLFW=ON -DMODULE_NANOVG=ON   # only needed for -m gui
  # -DMODULE_LWS=ON                     # only needed for -t lws
cmake --build build/native -j$(nproc)
cmake --install build/native
```

This directory's `CMakeLists.txt` just installs the JS files. Only the main script goes to `bin/`: `qjs-debugger.js` → `bin/qjs-debugger` (+ `qjsm-debugger` symlink), with its relative imports rewritten at install time to point into `lib/qjs-debugger/`. Everything else goes to `lib/qjs-debugger/`: the support modules (`attach.js`, `debugger.js`, `codec.js`, `session.js`, `engine-connection.js`, `transport.js`, `server-adapter.js`, `remote-client.js`, `vscode-dap.js`, `connector-lws.js`, `connector-qjsnet.js`, `client.js`), `gui/*.js` → `gui/`, the NanoVG web UI (`web/`, plus qjs-nanovg's `web/nanovg*` → `web/nanovg/`) and the DOM browser client (`examples/browser/index.html`, `ide.js`). `lib/quickjs/qjs-debugger.js` is generated to re-export `debugger.js` for `import 'qjs-debugger'`. Adding a new support module or GUI pane means adding it to the relevant `install(FILES …)` list here too.

Running:
```
qjs-debugger script.js                  # REPL, spawns qjs as debuggee
qjsm-debugger -m gui script.js          # native GUI, spawns qjsm
qjs-debugger -m server script.js        # HTTP + WS + engine TCP, all on one port
qjs-debugger -m dap                     # DAP adapter over stdio (VS Code spawns this)
```

`test/run.sh` is the regression suite (batch-mode cases, library, attach both directions, DAP and server clients). `Debugger`'s core logic is also exercised via the REPL; GUI changes are smoke-tested manually (`qjs-debugger -m gui target.js`: set a breakpoint, step, inspect variables, run to exit — see `gui/PLAN.md` "Testing"). Verify JS changes by actually running the affected mode against `examples/orbit.js` or a scratch script.

VS Code extension: load as an Extension Development Host (`code --extensionDevelopmentPath="$PWD" /path/to/project`), or package with `npx @vscode/vsce package` and `code --install-extension qjs-debugger-*.vsix`.

## Architecture

Small modules with strict layering; every class talks to its neighbors through a minimal duck-typed contract, not inheritance:

- `codec.js` — framing only: `%08x\n` + JSON + `\n`, incremental decoder. No imports.
- `session.js` — protocol state machine: seqs, pending requests, events. Zero imports.
- `transport.js` — byte transports: `SocketTransport` ('sockets', qjs-modules' `AsyncSocket`) and `StreamTransport` (qjs-lws). Each exposes `connect()`/`accept()`.
- `engine-connection.js` — framed messages over an injected transport; `StartEngine()` spawns the debuggee with the debugger armed (`QUICKJS_DEBUG_ADDRESS`/`QUICKJS_DEBUG_LISTEN_ADDRESS`).
- `debugger.js` — the headless `Debugger` model, the gdb-style command interpreter and the library API (`launch`/`break`/`continue`/`eval`/`on`); installed as `import 'qjs-debugger'` too. The biggest file and the one most other pieces depend on. Commands print text and return a result payload; `execute()` turns that into a `result` record (see `doc/json-protocol.md`).
- `qjs-debugger.js` — the CLI: argument parsing, REPL mode, batch mode (`--batch`/`--plain`/`--json`), server and dap modes.
- `vscode-dap.js` — DAP adapter (`-m dap`) wrapping the same `Debugger`/`EngineConnection` for VS Code.
- `gui/` — immediate-mode MVC panes on nanovg/glfw (`-m gui`); see `gui/PLAN.md` for the full design and the event-loop constraint below.
- `server-adapter.js`, `connector-lws.js`, `connector-qjsnet.js`, `client.js` — N-clients-to-1-engine fan-out and WebSocket connectors for `-m server`, plus the browser clients: `web/` (the default) runs the panes of `gui/` in the browser on a `RemoteDebugger` and stand-ins for `glfw`, `fs`, `path`, `repl`, so a change in `gui/` changes both and `gui/` must only use what those stand-ins provide; `examples/browser/` (DOM) is served at `/classic/`. `remote-client.js` is the terminal client of the same server (`connect`): a `RemoteCLI` standing in for `Debugger` in the REPL and batch mode, sending command lines over the WebSocket.

The three load-bearing contracts (read this before changing any of the above):
- a **transport** is `{ [Symbol.asyncIterator](), send(data), close() }` with static `connect(address, options)` / `accept(address, options)` (accept fires `options.listening()` once bound; the engine's outgoing connect does not retry).
- a **DebugSession** is constructed with a `send(obj)` function and fed via `dispatch(obj)`.
- the **Debugger** model is headless: all output goes through injected `print`/`printRaw` sinks, and state changes surface only through an `onEvent('running'|'stopped'|'exited')` hook — this is how the identical class backs both the REPL and the GUI.

### GUI mode specifics (`gui/`)

Immediate-mode MVC: Model = `Debugger` + a per-stop `Snapshot`; View = stateless `draw(app)` panes redrawn every frame, no widget state to sync; Controller = a thin input layer calling existing `Debugger` methods (`cmdNext`, `cmdContinue`, `resolveLocation`, …).

The one hard constraint: a blocking render loop (`while(!shouldClose){ render; swapBuffers; poll(); }`) starves the QuickJS event loop that services the debug socket and child stdio — the same failure class as bugs already fixed in the REPL. The frame loop must stay timer-driven (`setTimeout(tick, app.animating ? 16 : 40)` after `poll()`/`render()`/`swapBuffers()`), never a blocking loop.

Panes must never `await`. Async data (stack, scopes, displays) is fetched into a `Snapshot` object on `stopped`/frame-selection/expand events and panes just read whatever is currently in it, showing `'pending'` placeholders until it resolves.

Font: `~/.fonts/MiscFixedSC613.ttf` (fixed-cell; draw at integer pixel positions/sizes, no fractional scaling), falls back to DejaVu Sans Mono with a warning.

## Transports and connection direction

Two independent axes, both configurable from the CLI and from VS Code launch configs:
- **transport**: `socket` (qjs-modules `AsyncSocket`, default) or `lws` (qjs-lws `TCPSocketStream`, `-t lws`).
- **direction**: debugger listens and the engine connects out (default, `-l`), or the engine listens and the debugger connects (`-c`).

When touching connection setup, changes usually need to work symmetrically for both transports and both directions — check `transport.js` and `engine-connection.js` together.

## TODO.md, BUGS and ChangeLog

`TODO.md`: one `-` entry per open item. Whenever work changes what an entry describes (done, partly done, harder than described, a new gap), update it in the same task; delete finished entries. Postponed items go under `## Postponed`. For the global "Track detours" rule this is the task list: put the open threads under `## Open threads` and mark the one in progress.

`BUGS`: append a newly discovered bug at the end as soon as it is found, without being asked, and check at the end of a task that everything noticed is logged. Plain lowercase text without back-quotes, a sentence or two, always with the source location:

    - <canonical-name> (<file>:<line>): <what is broken and how it was confirmed>

        <code that triggers it, or a one-line note>

`canonical-name` is a short kebab-case handle. Remove the entry once the bug is fixed; the history belongs in the commit message and `ChangeLog`.

`ChangeLog`: every change of the project is recorded in GNU style, in the same task, newest first:

- header `YYYY-MM-DD  Author Name  <email>` (two spaces between the fields); reuse it for the same date and author
- entries start with a TAB, `* file (function): what changed.`, continuation lines also indented by a TAB; several files or functions of one change share an entry; a new one is written `New.`
- say what the change does and why, not how it was found; one entry per logical change, separated by a blank line; wrap at 75 columns

## After every task or fix

Do all of this without being asked, once per task or fix:

1. write a test for it and run the suite, `test/run.sh`; add the test to the test file that already covers the same facility (`test/cases/`, `test/*.test.js`, ...), create a new one only if there is none
2. re-install: `cmake --install build/x86_64-linux-gnu`
3. commit and push

A change with nothing to test (docs, logs) skips the test. Do not commit while the suite fails, say so instead. Commit only the files of the task.

## Git commits

Do not add the `Co-Authored-By:` or `Claude-Session:` trailers (or any other
attribution lines) to commit messages in this project, even when Claude Code's
attribution guidance asks for them. This project's own rule overrides it.
