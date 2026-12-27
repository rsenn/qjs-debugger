# qjs-debugger

A gdb-style source-level debugger for [QuickJS](https://github.com/rsenn/quickjs)
(rsenn fork), written in JavaScript and running on QuickJS itself. Two
frontends — an interactive terminal REPL and a native GUI (nanovg/glfw) —
drive the engine's built-in debugger protocol over a pluggable transport.

## Features

- **gdb-compatible command set** — `run`, `start` (temporary breakpoint on
  `main()`, falls back to the first top-level statement), `starti`,
  `continue`, `next`, `step`, `finish`, `backtrace`/`frame`/`up`/`down`,
  `print` (objects with their members, three levels deep), `display`/`undisplay` (watches), `info
  breakpoints|locals|closure|globals|functions|stack|frame|display|sources`, `list`, `search`, `catch`, `kill`,
  `set args`, `set var`, `tbreak`, `trace LOC [if EXPR] [-- TEXT]` (a tracepoint: prints and keeps running), `break … if EXPR`, `watch`, `until`, `eval`, `call`,
  `enable`, `disable`, `ignore`, `echo`, `info source|program`, `file`, `--args` on the command line, empty line repeats the
  last stepping command, unique-prefix command matching and the usual
  single-letter aliases (`b`, `r`, `c`, `n`, `s`, `p`, `bt`, …).
- **Breakpoints by location or name** — `file.js:12`, plain line numbers,
  function names (stopping on the first body line) and `Class.prototype.methodName`, resolved by a simple
  RegExp scan over the primary source and everything it reaches through
  relative imports (no parser needed).
- **Tab completion** — debuggee identifiers (locals, closure, globals of
  the selected frame) for `print`/`display`, source files and scanned
  function names for `break`.
- **GUI mode** (`-m gui`) — source pane with the REPL's syntax-highlight
  colors and a click-to-toggle breakpoint gutter, stack pane with frame
  selection, lazily expanded (and cycle-safe) variables tree, a watches
  pane sharing the `display` model, a console with a full gdb command
  line (completion + history), hover value tooltips, a files pane
  with an outline view (below), clickable scrollbars, and keyboard shortcuts, shown on the toolbar buttons. Right click in the
  source view: Run to here, Add watch, Add/Remove breakpoint (conditional,
  enable/disable, ignore count), with the value of the identifier under the
  pointer on top. F9 toggles a breakpoint at the line under the pointer (else
  the stop line), Ctrl+F10 runs to it, F6 pauses.
  The **Breakpoints** tab beside Stack lists them with their condition and hit
  count: the box enables, a click shows the line, right click edits; its last
  row stops on exceptions.
  In **Variables**, what was opened stays open from step to step and values
  the last step changed are marked (watches too). Double click a value, or
  "Set value..." in the right click menu, to change it; "Add watch" there
  watches a nested property. A cut value shows in full under the pointer.
  The native window keeps breakpoints and watches per program, and the pane
  and window sizes, in `$XDG_CONFIG_HOME/qjs-debugger/gui.json`.
  Right-click in the file tree: expand the branch or everything, collapse all, set a
  filter pattern (substring, or a glob with `*`/`?`; empty shows all). The tree hides
  what `.gitignore` in the working directory lists, or without one paths matching
  `/(\.git\b|\bbuild\/)/`; the menu's "Show ignored files" brings them back.
  Ctrl-F searches the text of the program and all its imported sources (Enter searches, Up/Down select, Enter or a click opens the match, Esc closes).
- **Files and outline** (GUI and web UI) — the files pane starts with the
  program's imports; its title bar button switches to all files. The
  outline button splits the pane: the shown file and its parent
  directories above, its `scope:identifier` symbols below (in source
  order), with toggles for functions (on by default), classes and data
  (without variables declared inside functions). A click on a symbol goes
  to its line. The outline view and the toggles are kept across sessions
  (`$XDG_CONFIG_HOME/qjs-debugger/gui.json`; in the browser,
  `localStorage`).
  After a click into either list, typing filters it: a substring, or an
  fnmatch pattern (`*`, `?`, `[a-z]`) of the last path parts of a file
  name (`scope:identifier` parts of a symbol); an upper-case letter makes
  it case-sensitive. Up/Down and Enter pick a match, Esc clears the
  pattern, a second Esc gives the keyboard back.
- **Transport-agnostic** — `AsyncSocket` from qjs-modules' `sockets`
  (default) or lws raw TCP streams from qjs-lws (`-t lws`); in both
  directions: the debugger listens and the engine connects out
  (default), or the engine listens and the debugger connects (`-c`).
- **Two install names** — `qjs-debugger` spawns `qjs` as the debuggee,
  `qjsm-debugger` (a symlink) spawns `qjsm`.

![The GUI debugging examples/orbit.js](doc/gui-session.png)

*The GUI mode stopped inside `Body.prototype.advance` of
[examples/orbit.js](examples/orbit.js): breakpoint set by method name
from the console's gdb prompt, the stop line highlighted in the
syntax-colored source, the call stack with the selected frame, `this`
expanded two levels deep in the variables tree, two watch expressions
tracking `this.pos.x` and `this.vel.x` across stops, and the program's
own stdout interleaved with the session log in the console.*

Because the engine-side protocol (`CONFIG_DEBUGGER`, on by default in the
fork) is compiled into libquickjs, any script or module that runs under
`qjs`/`qjsm` can be debugged — making this the missing piece for everyday
QuickJS development: set a breakpoint by function name, step through
module code, inspect locals and closures, watch expressions across stops.

## Usage

    qjs-debugger script.js                  # debug script.js under qjs
    qjs-debugger --args script.js a b c     # pass arguments to the program
    qjsm-debugger script.js                 # same, debuggee runs under qjsm
    qjsm-debugger -m gui script.js          # native GUI instead of the REPL
    qjs-debugger connect [HOST:]PORT        # terminal client of a running server

    -m, --mode MODE       repl | server | gui | dap   (default: repl)
    -a, --address ADDR    debug address          (default: a port of our own
                                                for a spawned debuggee,
                                                127.0.0.1:9901 with -e)
    -l, --listen          listen on ADDR, engine connects out (default)
    -c, --connect         engine listens on ADDR, debugger connects
    -t, --transport NAME  socket (AsyncSocket) | lws (TCPSocketStream)
        --log FILE        server mode: log to FILE (default: only the URL is printed)
    -p, --port PORT       server mode: HTTP, WS ('debugger' subprotocol: JSON,
                          'debugger-raw': wire protocol) and the engine's TCP
                          connection all share PORT (default: 8998)
        --host ADDR       server mode: address to listen on (default:
                          127.0.0.1; 0.0.0.0 lets other machines in)
    -x, --batch FILE      commands from FILE ('-': stdin), no line editor
        --plain           plain text, no ANSI (commands from stdin)
        --json            one JSON record per line
        --strict          batch: stop at the first failed command
        --timeout SECS    batch: kill the debuggee after SECS (exit 124)
    -i, --interpreter I   debuggee interpreter (default: qjs; qjsm-debugger: qjsm)

A typical REPL session:

    (qjs-dbg) break Counter.prototype.increment
    Breakpoint 1 at test.js:11
    (qjs-dbg) start
    Temporary breakpoint 2 at test.js:17
    Temporary breakpoint 2, main () at test.js:17
    (qjs-dbg) next
    (qjs-dbg) print c.n + 1
    $1 = 1
    (qjs-dbg) display this.n
    (qjs-dbg) continue
    Breakpoint 1, increment () at test.js:11

Scripts and tools do not need a terminal: `--batch`/`--json` run a command
file or stdin and print plain text or JSON records (in any mode `return [EXPR]`
leaves the current function at once (quickjs patch 017), `watch -l OBJ.PROP`
has the engine watch that property without single-stepping, `source
FILE` runs a command file and `define NAME` … `end` makes a command out of
several, with `$arg0`.. and `$argc`), and `import { Debugger }
from 'qjs-debugger'` gives the same model as a library (see
[doc/json-protocol.md](doc/json-protocol.md)):

    printf 'break d.js:3\nrun\nprint a\ncontinue\n' | qjsm-debugger --json d.js

In the GUI the same engine/session is driven by clicks: the gutter
toggles breakpoints (Shift-click: a tracepoint), the source tree on the left (Ctrl-B hides it)
opens other sources for setting breakpoints, stack rows select frames, `+`
rows expand objects, the watches pane adds/removes expressions, and the
console's `(qjs-dbg)` prompt accepts every REPL command with completion (Tab),
the terminal REPL's history file and its editing keys (Ctrl-A/E/K/U/W/Y/P/N,
Ctrl-Left/Right; PageUp/Down search for lines beginning like the typed one).

To attach to an engine you started yourself, arm it with the
environment variable and let the debugger connect:

    QUICKJS_DEBUG_LISTEN_ADDRESS=127.0.0.1:9901 qjsm myscript.js &
    qjsm-debugger -c -a 127.0.0.1:9901 myscript.js

(the reverse direction uses `QUICKJS_DEBUG_ADDRESS` with the debugger
in its default listening mode).

A process started without any `QUICKJS_DEBUG_*` can be attached by pid (repl,
gui and server mode; in VS Code an `attach` configuration with `pid`), if its
runtime has debugger-on-signal (quickjs patch `010-sigusr1-ephemeral-port`).
The process has to be running code: an idle one polls the signal too rarely.
Without `/proc` (macOS, BSD; untested there) `lsof` or `ss` find the listener
and `--force` is needed, as the signal handler cannot be checked:

    qjsm-debugger attach 1234      # or: --pid 1234, --pid=1234
    qjsm-debugger --pid 1234 --signal USR2   # target runs with QUICKJS_DEBUG_SIGNAL=USR2

The debugger checks that the process exists and has a handler for the signal
(`--force` skips that check; without a handler the signal kills the process),
sends the signal, finds the new LISTEN socket of the pid in `/proc` (a few
seconds at most), connects to it and stops at the entry, like `gdb -p` (batch
mode too: the commands start on the stopped process). `run` then means
`continue`; quitting detaches and the process goes on. One client per signal:
the target's listener closes after the first connection; a listener left
waiting by an earlier attempt is reused, no signal is sent. Breakpoints and
steps only take effect in functions entered after the attach: a frame that is
already running keeps its non-debug dispatch.

`server` mode serves a browser UI on the same port as the WebSocket and the
engine's own TCP connection (a protocol client that connects while the
program is stopped gets the current `StoppedEvent`):

    qjs-debugger -m server script.js
    # then open http://localhost:8998/ (default port)

The page is the GUI: the panes of `gui/`, drawn by qjs-nanovg's WebAssembly
build of NanoVG, with the same mouse and keyboard controls as `-m gui`. The
Right click in the console, stack, variables, watches or source offers to
copy (the canvas has no text selection). Dead keys and input methods work; on
a touch screen a tap clicks, a drag scrolls (on a splitter it drags it) and a
long press is the right button. Files are loaded in the background, so a pane
may fill in a moment after it opens. The
server holds the debugger; the page mirrors its state, so several pages (and
reloads) show the same session. Run, Start and Kill are disabled there: the
server starts the program. It needs `nanovg.js`, `nanovg-web.js` and
`nanovg-web.wasm`, looked up in `$QJS_DEBUGGER_NANOVG`, `web/nanovg/` (where
`cmake --install` puts them) and `../qjs-nanovg/web/`.

The older DOM UI is at `/classic/` (and at `/` when there is no NanoVG web
build). There the source gutter differs: Shift-click edits a breakpoint's
condition on the command line, Ctrl/Cmd-click toggles a tracepoint,
Ctrl/Cmd+Shift-click prefills `trace FILE:LINE -- `.

Both list files from `GET /tree[?path=DIR]` (JSON
`{ root, path, entries: [{ name, dir }] }`, refused outside the working
directory).

### Debugging a terminal program from a second terminal

A program that draws its own screen and reads keys needs a terminal to
itself. Start it under the server, and type the debugger commands in another
terminal:

    qjsm-debugger -m server app.js       # terminal 1: the program's screen
    qjsm-debugger connect 8998           # terminal 2: (qjs-dbg) prompt

`connect` takes `PORT`, `HOST:PORT` or a `ws://` URL and has the commands of
the REPL, also with `-x`/`--plain` for a batch. The server starts the program,
so `run`, `start` and `kill` are not available; `continue` leaves the entry.
File names are resolved by the server, relative to its working directory, or
by the end of the path of one of the program's sources.
`quit` only disconnects: the program and the breakpoints stay, and a later
client or the browser finds them. ^C asks the running program to pause, a
second ^C leaves the client. A pause (or a new breakpoint) sent while the
program is blocked, in a read for example, takes effect when that call
returns (quickjs patch 026). In the server's terminal ^C reaches the
program while it runs or a client has it stopped, and ends the server once
the program is gone.

The server has no authentication: whoever reaches the port can evaluate code
in the program. It therefore listens on 127.0.0.1 only; use `ssh -L
8998:127.0.0.1:8998 HOST` from elsewhere, or `--host`.

The debuggee writes its stdout/stderr straight to the terminal the debugger was
started from. `--capture-output` routes them through the debugger instead (GUI
console pane, browser client in server mode); `--json` and dap mode always do.

## VS Code extension

This directory is also a self-contained VS Code extension: it registers
the `qjs` debug type, whose adapter is `qjs-debugger -m dap` itself
(spawned fresh per debug session, talking DAP over stdio) — no separate
extension/build step. Load it as an Extension Development Host:

    code --extensionDevelopmentPath="$PWD" /path/to/your/project

or package and install it:

    npx @vscode/vsce package
    code --install-extension qjs-debugger-*.vsix

"Add Configuration" in `launch.json` offers three targets:

* **QuickJS: Launch** — spawns an engine for `program` and debugs it.
* **QuickJS: Attach (connect)** — connects to an engine already listening
  at `address` (`QUICKJS_DEBUG_LISTEN_ADDRESS`); nothing is spawned.
* **QuickJS: Attach (listen)** — listens at `address` for an engine to
  connect out (`QUICKJS_DEBUG_ADDRESS`); nothing is spawned.

The adapter supports conditional breakpoints (`condition`), hit counts
(`hitCondition`: `N`, `==N`, `>N`, `>=N`, `<N`, `<=N`, `%N`), function
breakpoints (`setFunctionBreakpoints`; `A.b` matches a function `b`), the
exception filters `exceptions` (all) and `uncaught` (only where the exception
escapes the outermost frame), `exceptionOptions` break modes and
`exceptionInfo`. These need an engine with the quickjs patches 011 and 012.

Also supported: `setVariable` and `setExpression` (locals, closure variables,
globals and object properties; the value is an expression), `modules`
(with paging), `loadedSources` and `source`. Frames whose file is not on disk
(eval'd, bundled or compiled-in code) carry a `sourceReference` and `source`
fetches their text from the engine, which keeps it when started with
`QUICKJS_DEBUG_KEEP_SOURCE` or a `QUICKJS_DEBUG_*ADDRESS` (set for engines the
adapter spawns; an engine attached by pid may answer with an error). In launch
mode the debuggee's stdout and stderr arrive as `output` events with category
`stdout` / `stderr`; log points use `console`. Needs patch 013 as well.

Execution control: `threads` lists every context of the runtime (`thread`
events follow context creation and exit; only the stopped context has frames,
the others answer an empty stack), `stepInTargets` lists the calls on the
current line and `stepIn` with a `targetId` enters that one, `breakpointLocations`
returns the lines with code (the requested line itself when the engine does not
know the file yet), and `restart` kills the debuggee and relaunches the launch
configuration, replaying the breakpoints (launch mode only, attach answers an
error). Run-to-cursor and `goto` are not implemented; a one-shot breakpoint plus
`continue` would do for the former. These need the quickjs patch 014 (011-014 in
all); with an older engine `threads` falls back to a single entry.

Low level: `disassemble` (frames carry an `instructionPointerReference`),
`setInstructionBreakpoints` (set on an address from a disassembly),
`readMemory` / `writeMemory` (for ArrayBuffers, typed arrays and DataViews that
`variables` gave a `memoryReference`) and data breakpoints
(`dataBreakpointInfo` / `setDataBreakpoints`: write watches on own properties of
objects and globals, reported just after the writing opcode). Watching frame
locals is not available. These need the group 4 engine commit (quickjs
5df93e2). `next` and `stepIn` with `granularity` `instruction` step by one
bytecode instruction (quickjs 6c2bd65).

See `configurationAttributes` in `package.json` for the full set of
launch/attach fields (`interpreter`, `cwd`, `transport`, `stopOnEntry`, …).

## Dependencies

| What | Needed for | Notes |
| --- | --- | --- |
| [rsenn/quickjs](https://github.com/rsenn/quickjs) | everything | engine with the debugger protocol (`CONFIG_DEBUGGER`, default ON) |
| qjs-modules (submodule) | everything | `qjsm`, `repl`, `sockets`, `child_process`, `fs`, `path`, … |
| qjs-glfw + qjs-nanovg (submodules) | `-m gui` | need GLFW 3 and OpenGL development packages |
| qjs-lws (submodule) | `-t lws` only | vendored libwebsockets |
| `~/.fonts/MiscFixedSC613.ttf` | `-m gui` | falls back to DejaVu Sans Mono |
| cmake ≥ 3.9, C compiler | building | |

## Building

Everything lives in the quickjs fork; the subprojects are git
submodules and build through the top-level CMakeLists:

    git clone --recurse-submodules https://github.com/rsenn/quickjs.git
    cd quickjs

    cmake -B build/native \
      -DCMAKE_BUILD_TYPE=RelWithDebInfo \
      -DBUILD_SHARED_LIBS=ON \
      -DMODULE_MODULES=ON \
      -DMODULE_DEBUGGER=ON \
      -DMODULE_GLFW=ON -DMODULE_NANOVG=ON     # only needed for -m gui
      # -DMODULE_LWS=ON                       # only needed for -t lws

    cmake --build build/native -j$(nproc)
    cmake --install build/native

What the pieces produce:

- **quickjs** — `libquickjs` and `qjs`, with the debugger protocol
  compiled in (`CONFIG_DEBUGGER` defaults to ON on native builds; the
  engine reads `QUICKJS_DEBUG_ADDRESS` / `QUICKJS_DEBUG_LISTEN_ADDRESS`).
- **qjs-modules** (`MODULE_MODULES`, default ON) — the `qjsm`
  interpreter, the native modules (`sockets`, `child_process`, …) and
  the JS library incl. `repl.js`, installed into the module directory.
- **qjs-debugger** (`MODULE_DEBUGGER`, default ON) — `bin/qjs-debugger`,
  the `bin/qjsm-debugger` symlink, the support modules
  (`codec.js`, `session.js`, `transport.js`, `engine-connection.js`)
  and `bin/gui/` for the GUI mode.
- **qjs-glfw / qjs-nanovg** (`MODULE_GLFW` / `MODULE_NANOVG`, default
  OFF) — the `glfw` and `nanovg` modules the GUI imports.
- **qjs-lws** (`MODULE_LWS`, default OFF) — the `lws.so` stack behind
  the optional `tcpsocketstream` transport.

Each subproject also has its own CMakeLists and can be configured
standalone against an installed quickjs, but the all-in-one build above
is the supported path.

## Architecture

Small modules with strict layering; every class talks to its neighbors
through a minimal duck-typed contract:

    codec.js              framing only: %08x\n + JSON + \n, incremental decoder
    session.js            protocol state machine: seqs, pending requests, events (zero imports)
    transport.js          byte transports: SocketTransport ('sockets') and
                          StreamTransport (qjs-lws), each with connect() and accept()
    engine-connection.js  framed messages over an injected transport; StartEngine()
                          spawns the debuggee with the debugger armed
    qjs-debugger.js       CLI: argument parsing, REPL, batch, server and dap modes
    debugger.js           the Debugger model + gdb command interpreter + library API (`import 'qjs-debugger'`)
    gui/                  immediate-mode MVC panes on nanovg/glfw (see gui/PLAN.md)
    server-adapter.js,    N clients <-> 1 engine fan-out and WebSocket connectors
    connector-*.js,       for server mode and browser clients
    client.js
    remote-client.js      `connect`: the REPL and batch mode on a server

The three load-bearing contracts: a **transport** is
`{ [Symbol.asyncIterator](), send(data), close() }` with static
`connect(address, options)` / `accept(address, options)` (accept fires
`options.listening()` once bound — the engine's outgoing connect does
not retry); a **DebugSession** is constructed with a `send(obj)`
function and fed via `dispatch(obj)`; the **Debugger** model is
headless — output goes through injected `print`/`printRaw` sinks and an
`onEvent('running'|'stopped'|'exited')` hook, which is how the same
class backs both the REPL and the GUI.
