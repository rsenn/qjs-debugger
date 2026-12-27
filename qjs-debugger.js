#!/usr/bin/env qjsm
/**
 * qjs-debugger — gdb-style command line debugger for QuickJS.
 *
 * Installed as bin/qjs-debugger and bin/qjsm-debugger; the name decides
 * which interpreter is spawned for the debuggee (qjs or qjsm).
 *
 * Modes: repl (default), server, gui, dap. The Debugger model itself lives
 * in debugger.js (also importable as a library).
 *
 * Usage:
 *   qjs-debugger script.js
 *   qjs-debugger --args script.js arg1 arg2 ...
 *   qjs-debugger --batch cmds.txt --json script.js
 *   qjs-debugger attach PID           (or --pid PID, --pid=PID)
 */
import { spawn as spawnProcess } from 'child_process';
import { readFileSync, readdirSync } from 'fs';
import { getcwd, getpid, open as osOpen, O_RDONLY, read as osRead, setReadHandler, stat as osStat, setTimeout as osSetTimeout, signal as osSignal, SIGINT, SIGQUIT, SIGUSR1 } from 'os';
import { basename, dirname, isDirectory, join, resolve } from 'path';
import { REPL } from 'repl';
import { err as std_err, exit, getenv, open as fopen, out as stdout, puts } from 'std';
import { TextDecoder, TextEncoder } from 'textcode';
import process from 'process';
import Console from 'console';
import { EngineConnection, OwnAddress } from './engine-connection.js';
import { RemoteCLI, ServerURL } from './remote-client.js';
import { Debugger, DEFAULT_ADDRESS } from './debugger.js';
import { SocketTransport, StreamTransport } from './transport.js';
import { DebuggerServerAdapter } from './server-adapter.js';
import { DAPAdapter } from './vscode-dap.js';


/* ------------------------------------------------------------------ *
 *  batch mode — commands from a file or stdin, plain or JSON output   *
 * ------------------------------------------------------------------ */

/**
 * Line source over a file descriptor: each readLine() resolves with the next
 * line (without its newline), or null at end of input. Lines are cut on raw
 * bytes so a multi-byte character split across reads decodes intact.
 */
function LineReader(fd) {
  const buf = new ArrayBuffer(4096);
  const decoder = new TextDecoder();
  const lines = [];
  const waiters = [];
  let pending = new Uint8Array(0);
  let eof = false;

  const settle = () => {
    while(waiters.length && (lines.length || eof)) waiters.shift()(lines.length ? lines.shift() : null);
  };

  setReadHandler(fd, () => {
    let r;
    try {
      r = osRead(fd, buf, 0, buf.byteLength);
    } catch(e) {
      r = 0;
    }

    if(r > 0) {
      const joined = new Uint8Array(pending.length + r);
      joined.set(pending, 0);
      joined.set(new Uint8Array(buf, 0, r), pending.length);

      let start = 0;
      for(let i = 0; i < joined.length; i++) {
        if(joined[i] != 10) continue;
        lines.push(decoder.decode(joined.subarray(start, i)).replace(/\r$/, ''));
        start = i + 1;
      }
      pending = joined.slice(start);
    } else {
      if(pending.length) lines.push(decoder.decode(pending).replace(/\r$/, ''));
      pending = new Uint8Array(0);
      eof = true;
      setReadHandler(fd, null);
    }
    settle();
  });

  return {
    readLine: () => new Promise(resolve => (waiters.push(resolve), settle())),
  };
}

/**
 * Run the debugger from a command script, no line editor, no ANSI.
 *
 *   source   '-' (stdin) or a file name
 *   json     one JSON record per line instead of text (see doc/json-protocol.md)
 *   strict   stop at the first failed command
 *   timeout  seconds after which the debuggee is killed and the exit status is 124
 *
 * Exit status: 124 on timeout, else the `quit CODE` given, else 1 if any
 * command failed, else the debuggee's exit status (128+N when killed by
 * signal N), else 0.
 */
async function StartBatch(dbg, { source = '-', json = false, strict = false, timeout = 0, preamble = null } = {}) {
  const write = s => (stdout.puts(s), stdout.flush());
  dbg.completion = false;

  if(json) {
    dbg.print = () => {};
    dbg.captureOutput = true; /* inherited output would corrupt the record stream */
    dbg.printRaw = () => {};
    dbg.emit = record => write(JSON.stringify(record) + '\n');
    dbg.collectState = true;
  } else {
    dbg.print = (...args) => write(args.join(' ') + '\n');
    dbg.printRaw = s => write(s);
  }

  let fd = 0;
  if(source != '-') {
    fd = osOpen(source, O_RDONLY);
    if(fd < 0) {
      puts(`${source}: cannot open command file\n`);
      exit(1);
    }
  }

  let status = null; /* set by quit CODE */
  let failed = false;
  let timedOut = false;
  dbg.onQuit = code => (status = code ?? false);

  if(timeout > 0)
    osSetTimeout(() => {
      timedOut = true;
      dbg.close();
      write(json ? JSON.stringify({ type: 'result', command: '', ok: false, error: `timeout after ${timeout}s` }) + '\n' : `timeout after ${timeout}s\n`);
      exit(124);
    }, timeout * 1000);

  const reader = LineReader(fd);

  /* attached by pid: connect and stop at the entry first, so the commands act on a stopped process */
  if(preamble) {
    if(!json) write(`(qjs-dbg) ${preamble}\n`);
    try {
      await dbg.execute(preamble);
    } catch(err) {
      if(!json) write(`${err?.message ?? err}\n`);
    }
    if(dbg.lastError !== null) failed = true;
  }

  for(let line; (line = await reader.readLine()) !== null && status === null; ) {
    line = line.trim();
    if(line == '' || line[0] == '#') continue;

    if(!json) write(`(qjs-dbg) ${line}\n`);

    try {
      await dbg.execute(line);
    } catch(err) {
      if(!json) write(`${err?.message ?? err}\n`);
    }

    if(dbg.lastError !== null) {
      failed = true;
      if(strict) break;
    }
  }

  dbg.close();

  if(timedOut) return;
  stdout.flush();
  exit(typeof status == 'number' ? status : failed ? 1 : (dbg.exitCode ?? 0));
}

/* ------------------------------------------------------------------ *
 *  repl mode                                                          *
 * ------------------------------------------------------------------ */

function StartREPL(dbg) {
  const repl = (globalThis.repl = new REPL(undefined, false));
  repl.ps1 = '(qjs-dbg) ';
  /* it would run the command line as JavaScript, here in the debugger */
  repl.preview = false;
  repl.historyLoad(null);

  const { log } = console;
  console.log = repl.printFunction(log);

  dbg.print = (...args) => repl.printStatus(args.join(' '), false);
  dbg.printRaw = repl.printFunction(s => (stdout.puts(s), stdout.flush()));

  /* gdb command interpreter instead of JS evaluation; '\' keeps REPL directives.
     Commands run asynchronously: lines entered meanwhile are queued. */
  const queue = [];

  const nextLine = () => {
    if(queue.length) runLine(queue.shift());
    else repl.cmdReadlineStart();
  };

  const runLine = expr => {
    if(expr == '') {
      if(!dbg.lastRepeat) return nextLine();
      expr = dbg.lastRepeat;
    } else repl.historyAdd(expr);

    repl.evalRunning = true;
    dbg
      .execute(expr)
      .catch(err => repl.printStatus(`${err?.message ?? err}`, false))
      .finally(() => {
        repl.evalRunning = false;
        nextLine();
      });
  };

  repl.handleCmd = function(expr) {
    if(expr === null) return false;
    if(expr[0] == '\\' || expr == '?') return REPL.prototype.handleCmd.call(this, expr);

    this.reset(); /* clear the line buffer so type-ahead starts fresh */

    if(this.evalRunning) queue.push(expr.trim());
    else runLine(expr.trim());

    return true;
  };

  /* tab completion: debugger commands get debugger candidates, '\' directives
     keep the REPL's JS completion */
  repl.getCompletions = function(line, pos) {
    if(line.startsWith('\\')) return REPL.prototype.getCompletions.call(this, line, pos);
    return dbg.getCompletions(line, pos);
  };

  /* Ctrl-C interrupts the running program instead of the debugger */
  const { controlC } = repl;
  repl.controlC = function(...args) {
    if(dbg.busy && dbg.session) {
      dbg.interrupt();
      return;
    }
    return controlC.call(this, ...args);
  };

  repl.addCleanupHandler(() => dbg.child && dbg.cmdKill());

  globalThis.dbg = dbg;
  repl.run();
  return repl;
}

/*
 * Connect: the terminal commands of a debugger running in -m server, interactive or from
 * --batch / stdin (--plain). Quitting leaves the server and its program running.
 */
async function Connect(spec, { name, batch, plain, strict, timeout }) {
  const url = ServerURL(spec);
  if(!url) throw new Error(`expected [HOST:]PORT or a ws:// URL, not '${spec}'`);

  const dbg = new RemoteCLI(url);

  if(batch !== null || plain) {
    dbg.print = text => puts(`${text}\n`);
    await dbg.connect();
    puts(`${dbg.status()}\n`);
    await StartBatch(dbg, { source: batch ?? '-', strict, timeout });
    return;
  }

  await dbg.connect();
  puts(`${name} (connected to ${url}) -- type "help" for a list of commands.\n${dbg.status()}\n`);
  StartREPL(dbg);
}

/* ------------------------------------------------------------------ *
 *  server mode — HTTP/WebSocket server (qjs-lws), N clients : 1 engine *
 * ------------------------------------------------------------------ */

const isFile = path => {
  const [st, err] = osStat(path);
  return !err && (st.mode & 0o170000) == 0o100000;
};

/**
 * Serve the debug protocol over WebSockets so any number of browser/REPL
 * clients can share one running engine (see server-adapter.js). dbg is
 * used purely as a config bag here (program/args/address/listen/transport)
 * — DebuggerServerAdapter, not dbg, is the session owner for this mode.
 *
 * One port, one LWSContext, all backed by the same DebuggerServerAdapter
 * (and hence the same single engine):
 *   - JSON and the engine's own length-framed wire protocol, both as WS,
 *     sharing the port: which one a client gets is purely which
 *     Sec-WebSocket-Protocol it asks for — `new WebSocket(url, 'debugger')`
 *     (one JSON message per WS frame) vs `new WebSocket(url,
 *     'debugger-raw')` (unmodified `%08x\n<json>\n` framing) —
 *     libwebsockets matches that name against every protocol on the vhost
 *     regardless of which mount matched the URL (see connector-lws.js's
 *     header comment), so no separate mount is needed per encoding.
 *   - qjs-lws's examples/debugger/demo.html UI: static files, GET
 *     /source?path=... for absolute-path sources, and the WS 'browser'
 *     protocol at /debug ide.js expects.
 *   - when dbg.listen (true, default), the engine's own connection: lws's
 *     listen-fallback (LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG
 *     + listenAcceptRole/listenAcceptProtocol) lets the same port both
 *     serve HTTP/WS *and* accept the engine's raw, non-HTTP TCP connection
 *     (armed with QUICKJS_DEBUG_ADDRESS=host:port) by sniffing whether the
 *     first bytes look like an HTTP request line — see connector-lws.js's
 *     LWSEngineConnector. This sidesteps forwardOutput's os.setReadHandler
 *     pipe polling colliding with qjs-lws's own event loop (see BUGS) by
 *     keeping the engine spawn+output capture on lws-native primitives too
 *     (SubprocessStream), rather than qjs-modules' AsyncSocket. dbg.listen
 *     = false (engine listens, we connect out) isn't part of that demo —
 *     it keeps using the plain EngineConnection.connect() path, dialing
 *     out to dbg.address rather than accepting on `port`.
 */
async function StartServer(dbg, { port = 8998, host = '127.0.0.1', logFile = null } = {}) {
  if(!dbg.program && !dbg.attached) {
    puts('No executable file specified. Use --args SCRIPT.js or pass it positionally.\n');
    exit(1);
  }

  /* the terminal belongs to the debuggee, which may be a TUI: after the
     banner nothing of ours goes there, only into `logFile` if given */
  const logTo = logFile ? fopen(logFile, 'a') : null;
  if(logFile && !logTo) {
    puts(`${logFile}: cannot open log file\n`);
    exit(1);
  }
  const log = text => {
    logTo?.puts(`[${new Date().toISOString()}] ${text}\n`);
    logTo?.flush();
  };
  let started = false;

  const { createServer, logLevel, LLL_ERR, LLL_WARN, LLL_NOTICE, LLL_USER, LWSMPRO_NO_MOUNT, LWSMPRO_FILE, LWSMPRO_CALLBACK, LWS_WRITE_HTTP_FINAL, LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG } = await import('lws.so');
  const { LWSConnector, LWSEngineConnector } = await import('./connector-lws.js');

  const adapter = new DebuggerServerAdapter({ timeout: 0 });
  adapter.onstatus = msg => log(`[server] ${msg}`);

  /* ide.js connects with `new WebSocket(url, 'browser')` — an explicit
     Sec-WebSocket-Protocol header, required for mount-based dispatch to
     work correctly on a context that also serves other protocols (see
     connector-lws.js's header comment) — so name it to match. */
  /* the gdb-style interpreter works on the adapter's engine session; its text
     output goes to every client ('console' messages), the breakpoint table
     is published after each command so the clients' gutters follow it */
  dbg.print = (...args) => adapter.broadcast({ type: 'console', text: args.join(' ') });
  /* captured output goes to the clients by pumpOutput(), only 'echo' is ours */
  dbg.printRaw = (s, stream) => stream == 'echo' && adapter.broadcast({ type: 'console', text: s.replace(/\n$/, '') });
  dbg.echoDisplays = true;

  /* the whole model state, for clients that mirror it: after each command, on
     each change, and when a client asks with an empty command line */
  let running = false,
    stopSeq = 0;
  const cwd = () => resolve(dbg.cwd ?? getcwd()[0]);
  const gitignore = () => {
    try {
      return readFileSync(join(cwd(), '.gitignore'), 'utf-8');
    } catch(e) {
      return null;
    }
  };

  const publishBreakpoints = () =>
    adapter.broadcast({
      type: 'event',
      event: {
        type: 'breakpoints',
        breakpoints: dbg.breakpoints.map(Debugger.breakpointRecord),
        program: dbg.program,
        sources: dbg.sourceFiles(),
        lastRepeat: dbg.lastRepeat,
        cwd: cwd(),
        gitignore: gitignore(),
        state: !dbg.child || !dbg.session ? 'exited' : running || !dbg.stack.length ? 'running' : 'stopped',
        stopSeq,
        exited: dbg.lastStop?.type == 'exited',
        reason: dbg.lastStop?.reason ?? null,
        stack: dbg.stack,
        currentFrame: dbg.currentFrame,
        displays: dbg.displays,
        stopOnException: dbg.stopOnException,
      },
    });

  /* a command run while adopt() looks for the program entry would move the
     program or stop it elsewhere, and before the engine has connected there is
     no program yet: they wait until the entry is reached */
  let enter;
  const entry = new Promise(resolve => (enter = resolve));

  dbg.onEvent = kind => {
    running = kind == 'running';
    if(kind == 'stopped') stopSeq++;
    publishBreakpoints();
  };

  adapter.oncommand = async (port, line, seq) => {
    let error = null;

    await entry;
    if(line.trim()) {
      try {
        await dbg.execute(line.trim());
        error = dbg.lastError;
      } catch(err) {
        error = `${err?.message ?? err}`;
        dbg.print(error);
      }
    }
    publishBreakpoints();
    if(seq) port.sendMessage({ type: 'done', seq, ...(error ? { error } : {}) });
  };

  adapter.oncomplete = (port, { line, cursor, seq }) => port.sendMessage({ type: 'done', seq, body: dbg.getCompletions(String(line), cursor | 0) });

  const attach = connection => {
    const session = adapter.attachEngine(connection);
    dbg.adopt(session, { runToMain: !dbg.attached, onEntry: enter }).then(
      () => (enter(), publishBreakpoints()),
      err => (enter(), dbg.print(`adopt: ${err?.message ?? err}`)),
    );
  };

  const browserConnector = LWSConnector(adapter, { mode: 'browser', name: 'browser' });
  const scriptDir = dirname(process.argv[1] ?? '.');
  const demoDir = join(scriptDir, 'examples', 'browser');
  const webDir = join(scriptDir, 'web');

  /* the NanoVG web UI needs qjs-nanovg's wasm build; without it '/' is the DOM UI */
  const nanovgDir = [getenv('QJS_DEBUGGER_NANOVG'), join(webDir, 'nanovg'), join(scriptDir, '..', 'qjs-nanovg', 'web')].find(dir => dir && ['nanovg.js', 'nanovg-web.js', 'nanovg-web.wasm'].every(f => isFile(join(dir, f))));
  if(!nanovgDir) log('[server] no NanoVG web build (qjs-nanovg/web, or QJS_DEBUGGER_NANOVG): serving the DOM UI');

  /* GET /source?path=<abs>, for stack frames outside demoDir (our targets
     are always given as absolute paths) — same as qjs-lws's own
     examples/debugger/server.js. Any *.js is served; other names only when
     they are the program or one of its sources (a script without extension). */
  function serveSource(wsi) {
    const m = (wsi.headers?.['uri-args'] ?? '').match(/(?:^|&)path=([^&]*)/);
    let path = m ? decodeURIComponent(m[1]) : null;

    /* frame filenames are relative to the debuggee's working directory */
    const base = dbg.cwd ?? getcwd()[0];
    if(path) path = resolve(base, path);

    const isSource = () => [dbg.program, ...dbg.sourceFiles()].some(f => f && resolve(base, f) === path);

    if(!path || !(path.endsWith('.js') || isSource())) {
      wsi.respond(400, { 'content-type': 'text/plain' });
      wsi.write('bad request: missing path or not a source file\n', LWS_WRITE_HTTP_FINAL);
      return;
    }

    let content;
    try {
      content = readFileSync(path, 'utf-8');
    } catch(e) {
      wsi.respond(404, { 'content-type': 'text/plain' });
      wsi.write('not found\n', LWS_WRITE_HTTP_FINAL);
      return;
    }

    wsi.respond(200, { 'content-type': 'text/javascript' }, new TextEncoder().encode(content).length);
    wsi.write(content, LWS_WRITE_HTTP_FINAL);
  }

  /* GET /font?name=mono|ui: the fonts of gui/theme.js, for the web UI */
  function serveFont(wsi) {
    const ui = /(?:^|&)name=ui(?:&|$)/.test(wsi.headers?.['uri-args'] ?? '');
    const paths = ui
      ? ['/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', '/usr/share/fonts/truetype/ubuntu/Ubuntu-R.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf']
      : ['/usr/share/fonts/truetype/ubuntu/UbuntuMono[wght].ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf', '/usr/share/fonts/TTF/DejaVuSansMono.ttf'];
    const path = paths.find(isFile);

    if(!path) {
      wsi.respond(404, { 'content-type': 'text/plain' });
      wsi.write('no font\n', LWS_WRITE_HTTP_FINAL);
      return;
    }

    /* wsi.write takes an ArrayBuffer, readFileSync may give a view on one */
    let data = readFileSync(path);
    if(ArrayBuffer.isView(data)) data = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    wsi.respond(200, { 'content-type': 'font/ttf' }, data.byteLength);
    wsi.write(data, LWS_WRITE_HTTP_FINAL);
  }

  /* GET /tree[?path=<dir>]: one directory of the source tree as JSON,
     { root, path, entries: [{ name, dir }] } in readdir order. The tree is the
     debuggee's working directory; anything outside it is refused. */
  function serveTree(wsi) {
    const root = resolve(dbg.cwd ?? getcwd()[0]);
    const m = (wsi.headers?.['uri-args'] ?? '').match(/(?:^|&)path=([^&]*)/);
    const path = resolve(root, m ? decodeURIComponent(m[1]) : '.');
    const reply = (status, body) => {
      const text = JSON.stringify(body);
      wsi.respond(status, { 'content-type': 'application/json' }, new TextEncoder().encode(text).length);
      wsi.write(text, LWS_WRITE_HTTP_FINAL);
    };

    if(path != root && !path.startsWith(root + '/')) return reply(403, { error: 'outside the source tree' });

    try {
      const entries = readdirSync(path)
        .filter(name => !name.startsWith('.') && name != 'node_modules')
        .map(name => ({ name, dir: !!isDirectory(join(path, name)) }));
      reply(200, { root, path, entries });
    } catch(e) {
      reply(404, { error: 'not a directory' });
    }
  }

  const browserMounts = [
    { mountpoint: '/tree', protocol: 'tree', originProtocol: LWSMPRO_CALLBACK },
    { mountpoint: '/debug', protocol: 'browser', originProtocol: LWSMPRO_NO_MOUNT },
    { mountpoint: '/source', protocol: 'source', originProtocol: LWSMPRO_CALLBACK },
    { mountpoint: '/font', protocol: 'font', originProtocol: LWSMPRO_CALLBACK },
    ...(nanovgDir
      ? [
          { mountpoint: '/classic', origin: demoDir, def: 'index.html', originProtocol: LWSMPRO_FILE, protocol: 'http' },
          { mountpoint: '/gui', origin: join(scriptDir, 'gui'), originProtocol: LWSMPRO_FILE, protocol: 'http' },
          { mountpoint: '/nanovg', origin: nanovgDir, originProtocol: LWSMPRO_FILE, protocol: 'http' },
          { mountpoint: '/', origin: webDir, def: 'index.html', originProtocol: LWSMPRO_FILE, protocol: 'http' },
        ]
      : [{ mountpoint: '/', origin: demoDir, def: 'index.html', originProtocol: LWSMPRO_FILE, protocol: 'http' }]),
  ];
  const protocols = [
    LWSConnector(adapter, { mode: 'json', name: 'debugger' }),
    LWSConnector(adapter, { mode: 'raw', name: 'debugger-raw' }),
    { name: 'http' },
    { name: 'source', onHttp: serveSource },
    { name: 'tree', onHttp: serveTree },
    { name: 'font', onHttp: serveFont },
    browserConnector,
  ];

  const { SubprocessStream } = await import('lws/subprocess-stream.js');

  /* set after the imports: lws's own modules install their logger when
     loaded. libwebsockets writes to stderr otherwise; a failure to start
     still shows there */
  logLevel(LLL_ERR | (logTo ? LLL_WARN | LLL_NOTICE | LLL_USER : 0), (level, msg) => {
    log(msg);
    if(!started && level == LLL_ERR) std_err.puts(`${msg}\n`);
  });

  /* attached by pid: the process is waiting for us on dbg.address */
  createServer(
    dbg.listen
      ? {
          port,
          iface: host,
          vhostName: 'localhost',
          options: LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG,
          listenAcceptRole: 'raw-skt',
          listenAcceptProtocol: 'engine',
          mounts: browserMounts,
          protocols: [...protocols, { name: 'engine', ...LWSEngineConnector({ onConnect: attach }) }],
        }
      : { port, iface: host, vhostName: 'localhost', mounts: browserMounts, protocols },
  );

  /* before the debuggee is spawned, so that it cannot draw over the line */
  stdout.puts(`Debugger server: http://${host}:${port}/ (browser demo), ws://${host}:${port}/ ('debugger' subprotocol: JSON, 'debugger-raw': wire protocol)\n`);
  stdout.flush();
  started = true;
  for(const name of ['log', 'info', 'warn', 'error', 'debug']) console[name] = (...args) => log(args.join(' '));

  /* the engine connects to our own port when we listen, so only the other direction needs an address */
  dbg.address ??= dbg.attached || dbg.external ? DEFAULT_ADDRESS : OwnAddress();

  /* ^C in this terminal is the program's; once that is gone it ends the server. A handler,
     unlike SIG_IGN, is not inherited by the program */
  for(const sig of [SIGINT, SIGQUIT]) osSignal(sig, () => adapter.connected || exit(128 + sig));

  if(dbg.attached) attach(await EngineConnection.connect(dbg.address, { transport: dbg.transport }));
  else if(dbg.listen) {
    const argv = ['/usr/bin/env', `QUICKJS_DEBUG_ADDRESS=${host == '0.0.0.0' || host == '::' ? '127.0.0.1' : host}:${port}`, dbg.interpreter, dbg.program, ...dbg.programArgs];

    if(dbg.captureOutput) {
      const child = SubprocessStream(argv);
      pumpOutput(child.stdout, 1, browserConnector);
      pumpOutput(child.stderr, 2, browserConnector);
    } else spawnProcess(argv[0], argv.slice(1), { cwd: dbg.cwd ?? undefined, stdio: 'inherit' });
  } else {
    spawnProcess(dbg.interpreter, [dbg.program, ...dbg.programArgs], {
      env: { ...process.env, QUICKJS_DEBUG_LISTEN_ADDRESS: dbg.address },
      cwd: dbg.cwd ?? undefined,
      stdio: 'inherit',
    });
    attach(await EngineConnection.connect(dbg.address, { transport: dbg.transport }));
  }
}

/* Forwards one of the debuggee's output streams to every connected
   'browser'-mode WS client as a channel-prefixed binary message
   (1 = stdout, 2 = stderr) — see qjs-lws's examples/debugger/demo.js. */
async function pumpOutput(stream, channel, connector) {
  const reader = stream.getReader();

  for(;;) {
    const { value, done } = await reader.read();
    if(done) break;

    const framed = new Uint8Array(1 + value.byteLength);
    framed[0] = channel;
    framed.set(new Uint8Array(value), 1);
    connector.broadcastBinary(framed.buffer);
  }
}

/* ------------------------------------------------------------------ *
 *  dap mode — debug adapter for VS Code                               *
 * ------------------------------------------------------------------ */

/**
 * Incremental decoder for the DAP stdio framing:
 *
 *     Content-Length: <n>\r\n\r\n<n bytes of JSON>
 *
 * Byte-accurate like codec.js's FrameDecoder (the header is pure ASCII,
 * so scanning for CRLFCRLF is safe even mid multi-byte UTF-8 body).
 */
class DAPFrameDecoder {
  #buf = new Uint8Array(0);

  constructor(onFrame) {
    this.onFrame = onFrame;
  }

  push(chunk) {
    const buf = new Uint8Array(this.#buf.length + chunk.length);
    buf.set(this.#buf, 0);
    buf.set(chunk, this.#buf.length);
    this.#buf = buf;

    for(;;) {
      let sep = -1;
      for(let i = 0; i + 3 < this.#buf.length; i++) {
        if(this.#buf[i] == 13 && this.#buf[i + 1] == 10 && this.#buf[i + 2] == 13 && this.#buf[i + 3] == 10) {
          sep = i;
          break;
        }
      }
      if(sep < 0) return;

      const header = new TextDecoder().decode(this.#buf.subarray(0, sep));
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if(!m) throw new Error('DAPFrameDecoder: missing Content-Length header');

      const length = +m[1];
      const bodyStart = sep + 4;
      if(this.#buf.length < bodyStart + length) return;

      const json = new TextDecoder().decode(this.#buf.subarray(bodyStart, bodyStart + length));
      this.#buf = this.#buf.subarray(bodyStart + length);
      this.onFrame(json);
    }
  }
}

/**
 * Run as a VS Code debug adapter over stdio: DAP requests in on stdin,
 * DAP responses/events out on stdout, both Content-Length framed. The
 * engine side is unchanged from the other modes — DAPAdapter (see
 * vscode-dap.js) is transport-agnostic and just wraps the same
 * EngineConnection-backed DebugSession that repl/gui use.
 *
 * stdout is reserved for the DAP stream: dbg.print/printRaw and console
 * output are redirected to DAP 'output' events (falling back to stderr
 * before a session exists) so nothing else can corrupt it.
 */
function StartDAP(dbg) {
  const encoder = new TextEncoder();
  let seq = 0;

  /* Log every DAP message crossing stdio (both directions) to a file,
     since stdout/stdin are the DAP stream itself and can't be used for
     logging. Enabled either by QJS_DEBUGGER_DAP_LOG=/path/to/file up
     front, or on demand by sending SIGUSR1 to this process, which opens
     a generated /tmp/qjs-dap-<pid>-<timestamp>.log. */
  let dapLog = null;
  const openDapLog = path => {
    if(dapLog) return;
    dapLog = fopen(path, 'a');
    console.error(`qjs-debugger: logging DAP traffic to ${path}`);
  };
  const dapLogPath = getenv('QJS_DEBUGGER_DAP_LOG');
  if(dapLogPath) openDapLog(dapLogPath);
  osSignal(SIGUSR1, () => openDapLog(`/tmp/qjs-dap-${getpid()}-${Date.now()}.log`));

  const logDAP = (direction, msg) => {
    if(!dapLog) return;
    dapLog.puts(`[${new Date().toISOString()}] ${direction} ${JSON.stringify(msg)}\n`);
    dapLog.flush();
  };

  const send = msg => {
    const json = JSON.stringify({ seq: ++seq, ...msg });
    logDAP('-->', { seq, ...msg });
    const length = encoder.encode(json).length;
    stdout.puts(`Content-Length: ${length}\r\n\r\n${json}`);
    stdout.flush();
  };

  const adapter = new DAPAdapter(send);
  adapter.defer = (fn, ms) => osSetTimeout(fn, ms);

  const output = (text, category = 'console') => adapter.event('output', { category, output: text });
  /* status lines for the client's debug console */
  const status = text => output(`[qjsm-debugger] ${text}\n`);
  const watch = session => {
    session.on('stopped', ev => status(ev.reason == 'entry' ? 'stopped at entry' : `stopped (${ev.reason}${ev.description ? `: ${ev.description}` : ''})`));
    session.on('terminated', () => status('program terminated'));
  };
  status(`DAP adapter started (pid ${getpid()})`);
  dbg.print = (...args) => output(args.join(' ') + '\n');
  dbg.captureOutput = true; /* stdout carries the DAP stream: output can only travel as events */
  dbg.printRaw = (s, stream) => output(s, stream == 'stderr' ? 'stderr' : 'stdout');
  adapter.fileExists = path => {
    try {
      return osStat(path)[1] === 0;
    } catch(e) {
      return false;
    }
  };

  let stopOnEntry = false;

  /* our stdin is the DAP stream: a debuggee that reads stdin (extract-c.js does when it has no
     file arguments) would swallow the client's requests and block, so it gets /dev/null */
  dbg.stdin = 'ignore';

  const configure = (args, defaultListen) => {
    if(args.address) dbg.address = args.address;
    /* launch without an explicit address: use a port of our own, since the fixed default
       would be shared with other (stale) adapters — the listener sets SO_REUSEPORT, so the
       engine could end up connecting to the wrong one */
    else if(!defaultListen) dbg.address ??= DEFAULT_ADDRESS;
    dbg.listen = typeof args.listen == 'boolean' ? args.listen : defaultListen;
    if(args.interpreter) dbg.interpreter = args.interpreter;
    if(args.cwd) dbg.cwd = args.cwd;
    if(args.env) dbg.env = { ...process.env, ...args.env };
    stopOnEntry = !!args.stopOnEntry;
  };

  /* launch: spawn a fresh engine for `program` (dbg.launchEngine(), same as the
     other modes) — listen defaults true (we accept, engine connects out) */
  let launchArgs = null; /* the last launch configuration, relaunched by 'restart' */

  const launch = async args => {
    launchArgs = args;
    if(!args.program) throw new Error("launch requires 'program'");
    configure(args, true);
    dbg.setProgram(args.program, args.args ?? []);
    status(`launching: ${[dbg.interpreter, args.program, ...(args.args ?? [])].join(' ')}${dbg.cwd ? ` (cwd ${dbg.cwd})` : ''}`);
    status(`waiting for the engine on ${dbg.address ?? 'a port of our own'} (${dbg.listen ? 'listening, engine connects out' : 'engine listens, connecting'})`);
    const entry = await dbg.launchEngine();
    if(stopOnEntry && entry) await dbg.toProgramEntry(entry);
    adapter.attachSession(dbg.session);
    watch(dbg.session);
    status(`launched, process ${dbg.child?.pid ?? '?'} connected${stopOnEntry ? ', stopping on entry' : ''}`);
  };
  adapter.onLaunch = launch;

  /* restart: kill the debuggee and start the same configuration again (launch mode only); the
     adapter replays the client's breakpoints into the new session */
  adapter.onRestart = async args => {
    if(!launchArgs) throw new Error('restart is only supported for launched programs');
    const config = { ...launchArgs, ...args };
    status('restarting');
    if(dbg.child) dbg.cmdKill();
    await launch(config);
  };

  /* attach: connect to (or accept from) an already-running engine at
     `address` — never spawns anything, unlike dbg.launchEngine(); listen
     defaults false ("connect": the engine is already listening) */
  adapter.onAttach = async args => {
    configure(args, false);
    if(args.pid !== undefined) {
      const { attachByPid, processCwd } = await import('./attach.js');
      const { host, port } = await attachByPid(+args.pid, { signal: args.signal ?? 'USR1', force: !!args.force });
      dbg.address = `${host}:${port}`;
      dbg.listen = false;
      dbg.cwd ??= processCwd(+args.pid) ?? undefined;
      stopOnEntry ||= args.stopOnEntry !== false; /* like gdb -p */
    }
    if(!dbg.address) throw new Error("attach requires 'address' or 'pid'");
    status(`attaching to ${dbg.address} (${dbg.listen ? 'waiting for the engine to connect' : 'connecting to the listening engine'})`);

    dbg.connection = dbg.listen
      ? await EngineConnection.accept(dbg.address, { transport: dbg.transport })
      : await EngineConnection.connect(dbg.address, { transport: dbg.transport });

    dbg.session = dbg.connection.attachSession({ timeout: 0 });
    await dbg.session.waitEvent('stopped'); /* the engine stops at 'entry' as soon as it attaches */
    adapter.attachSession(dbg.session);
    watch(dbg.session);
    status('attached');
  };

  /* breakpoints (setBreakpoints/setExceptionBreakpoints) are only sent by
     VS Code once launch/attach has responded; resume past the automatic
     entry stop once they're all in, signaled by configurationDone —
     unless the launch/attach config asked to stay stopped */
  adapter.onConfigurationDone = async () => {
    if(stopOnEntry) {
      status('configuration done, staying stopped on entry');
      /* the engine's own entry stop happened before the client could listen for it (the adapter
         swallows it); report it now so the client knows the program is paused and enables stepping */
      adapter.event('stopped', { reason: 'entry', threadId: 1, allThreadsStopped: true });
    }
    else {
      status('configuration done, running');
      await dbg.session?.request('continue').catch(() => {});
    }
  };

  adapter.onDisconnect = adapter.onTerminate = async () => {
    status('disconnecting');
    if(dbg.child) dbg.cmdKill();
    else dbg.connection?.close();
  };

  const decoder = new DAPFrameDecoder(json => {
    let request;
    try {
      request = JSON.parse(json);
    } catch(e) {
      return;
    }
    logDAP('<--', request);
    adapter.dispatch(request);
  });

  setReadHandler(0, () => {
    const buf = new ArrayBuffer(4096);
    let r;
    try {
      r = osRead(0, buf, 0, buf.byteLength);
    } catch(e) {
      r = 0;
    }
    if(r > 0) decoder.push(new Uint8Array(buf, 0, r));
    else {
      /* client went away without 'disconnect': don't leave the adapter (and its debuggee) behind */
      setReadHandler(0, null);
      status('client closed the connection, exiting');
      adapter.onDisconnect().finally(() => exit(0));
    }
  });
}

/* ------------------------------------------------------------------ *
 *  main                                                               *
 * ------------------------------------------------------------------ */

function Usage(name) {
  puts(`Usage: ${name} [OPTIONS] [SCRIPT.js]
       ${name} [OPTIONS] --args SCRIPT.js [ARGS...]
       ${name} [OPTIONS] attach PID        (also: --pid PID, --pid=PID)
       ${name} [OPTIONS] connect [HOST:]PORT   (commands for a running -m server)

  -m, --mode MODE       repl | server | gui | dap  (default: repl)
  -a, --address ADDR    engine debug address (default: a port of our own for
                        a spawned debuggee, 127.0.0.1:9901 with -e)
  -l, --listen          listen on ADDR, engine connects out (default)
  -c, --connect         engine listens on ADDR, debugger connects
  -e, --external        don't spawn the debuggee: "run" waits for (-l) or
                        connects to (-c) a process started elsewhere, e.g.
                        QUICKJS_DEBUG_ADDRESS=ADDR qjs script.js
                        (implied when no SCRIPT is given)
  -t, --transport NAME  socket (AsyncSocket) | lws (TCPSocketStream)
  -p, --port PORT       server mode: HTTP, WS ('debugger' subprotocol: JSON,
                        'debugger-raw': wire protocol) and the engine's TCP
                        connection all share PORT (default: 8998)
      --host ADDR       server mode: listen on the interface of ADDR (default:
                        127.0.0.1; whoever reaches PORT can run code in the
                        program)
      --log FILE        server mode: append the server's and libwebsockets'
                        messages to FILE. Without it only the line with the
                        URL is printed; the terminal is the debuggee's
  -x, --batch FILE      run the commands in FILE ('-': stdin), no line editor
      --plain           plain text output, no ANSI; commands from stdin
                        unless --batch is given (also: --no-color)
      --json            one JSON record per line (doc/json-protocol.md);
                        implies --plain
      --capture-output  pipe the debuggee's stdout/stderr through the debugger
                        (console pane in gui, browser in server mode); by
                        default it writes to this terminal. Always on with
                        --json and dap mode
      --strict          batch: stop at the first failed command
      --timeout SECS    batch: kill the debuggee after SECS, exit status 124
  -i, --interpreter I   debuggee interpreter (default: qjs, qjsm-debugger: qjsm)
      --pid PID         attach to a running qjs/qjsm process: send it
                        a signal, find the debugger listener it opens on
                        127.0.0.1 and connect to it (repl, gui, server).
                        The process must be a quickjs build with debugger-on-
                        signal; one client can attach per signal
      --signal NAME     the signal to send: USR1 (default), USR2, HUP; match
                        the target's QUICKJS_DEBUG_SIGNAL
      --force           send the signal even if the process has no handler for
                        it installed (it would be killed by it)
  -h, --help            show this help

Batch exit status: the 'quit CODE' given, else 1 if a command failed, else
the debuggee's exit status (128+N when killed by signal N), else 0.
`);
}

function main(...args) {
  const name = basename(process.argv[1] ?? 'qjs-debugger', '.js');
  let interpreter = name.startsWith('qjsm') ? 'qjsm' : 'qjs';

  let mode = 'repl',
    address = null,
    listen = true,
    external = false,
    transport = SocketTransport,
    port = 8998,
    batch = null,
    plain = false,
    json = false,
    strict = false,
    timeout = 0,
    pid = null,
    signal = 'USR1',
    force = false,
    capture = false,
    logFile = null,
    program = null,
    programArgs = [],
    host = '127.0.0.1';

  const connect = args[0] == 'connect';

  for(let i = 0; i < args.length; i++) {
    const arg = args[i];
    let m;

    if(arg == '--args' || arg == '--') {
      program = args[++i] ?? null;
      programArgs = args.slice(i + 1);
      break;
    } else if((m = arg.match(/^--host(?:=(.*))?$/))) host = m[1] ?? args[++i];
    else if(i == 0 && connect) continue;
    else if(i == 0 && arg == 'attach') pid = args[++i] ?? '';
    else if((m = arg.match(/^--pid(?:=(.*))?$/))) pid = m[1] ?? args[++i] ?? '';
    else if((m = arg.match(/^--signal(?:=(.*))?$/))) signal = m[1] ?? args[++i];
    else if(arg == '--force') force = true;
    else if(arg == '--capture-output') capture = true;
    else if((m = arg.match(/^--log(?:=(.*))?$/))) logFile = m[1] ?? args[++i];
    else if((m = arg.match(/^(?:-m|--mode)(?:=(.*))?$/))) mode = m[1] ?? args[++i];
    else if((m = arg.match(/^(?:-a|--address)(?:=(.*))?$/))) address = m[1] ?? args[++i];
    else if((m = arg.match(/^(?:-p|--port)(?:=(.*))?$/))) port = +(m[1] ?? args[++i]);
    else if((m = arg.match(/^(?:-x|--batch)(?:=(.*))?$/))) batch = m[1] ?? args[++i];
    else if((m = arg.match(/^--timeout(?:=(.*))?$/))) timeout = +(m[1] ?? args[++i]);
    else if((m = arg.match(/^(?:-i|--interpreter)(?:=(.*))?$/))) interpreter = m[1] ?? args[++i];
    else if(arg == '--plain' || arg == '--no-color') plain = true;
    else if(arg == '--json') json = true;
    else if(arg == '--strict') strict = true;
    else if(arg == '-l' || arg == '--listen') listen = true;
    else if(arg == '-c' || arg == '--connect') listen = false;
    else if(arg == '-e' || arg == '--external') external = true;
    else if((m = arg.match(/^(?:-t|--transport)(?:=(.*))?$/))) {
      const name = m[1] ?? args[++i];
      if(/^(socket|sockets?|async)/i.test(name)) transport = SocketTransport;
      else if(/^(lws|stream|tcp)/i.test(name)) transport = StreamTransport;
      else {
        puts(`${basename(process.argv[1] ?? 'qjs-debugger', '.js')}: unknown transport '${name}' (socket, lws)\n`);
        exit(1);
      }
    } else if(arg == '-h' || arg == '--help') {
      Usage(name);
      exit(0);
    } else if(arg.startsWith('-')) {
      puts(`${name}: unrecognized option '${arg}'\n`);
      Usage(name);
      exit(1);
    } else if(program === null) program = arg;
    else programArgs.push(arg);
  }

  const fail = text => {
    puts(`${name}: ${text}\n`);
    exit(1);
  };

  if(connect) {
    if(json || mode != 'repl') fail('connect: only the terminal commands, plain or interactive');
    if(programArgs.length) fail('connect: expected one [HOST:]PORT or ws:// URL');
    Connect(program ?? undefined, { name, batch, plain, strict, timeout }).catch(err => fail(`connect: ${err?.message ?? err}`));
    return;
  }

  let targetCwd = null; /* of the process attached by pid */

  if(pid !== null) {
    if(!/^\d+$/.test(pid)) fail(`attach: invalid pid '${pid}'`);
    if(program !== null) fail('attach: a PID and a SCRIPT cannot be given together');
    if(mode == 'dap') fail(`attach: in dap mode give the pid in the 'attach' configuration`);

    import('./attach.js')
      .then(async ({ attachByPid, processCwd }) => [await attachByPid(+pid, { signal, force }), processCwd(+pid)])
      .then(
        ([listener, cwd]) => {
          targetCwd = cwd;
          /* the target blocks in accept() until we connect, so connect right away */
          address = `${listener.host}:${listener.port}`;
          puts(`${name}: process ${pid} ${listener.reused ? 'already has a listener waiting' : 'is waiting'} on ${address}\n`);
          listen = false;
          external = true;
          start(true);
        },
        err => fail(`attach: ${err?.message ?? err}`),
      );
  } else start(false);

  function start(attaching) {
  /* dap mode reserves stdout for the DAP stream; everything console-ish goes to stderr */
  globalThis.console = new Console(mode == 'dap' ? process.stderr : process.stdout, {
    inspectOptions: { colors: !(plain || json || batch !== null), depth: 4, compact: 2, maxArrayLength: 100 },
  });

  const dbg = new Debugger({ interpreter, address, listen, transport });
  dbg.captureOutput = capture;
  if(program !== null) dbg.setProgram(program, programArgs);
  dbg.external = external || (program === null && (mode == 'repl' || mode == 'gui'));
  dbg.attached = !!attaching;
  if(targetCwd) dbg.cwd = targetCwd; /* its file names are relative to that */

  switch (mode) {
    case 'repl':
      if(batch !== null || plain || json) {
        StartBatch(dbg, { source: batch ?? '-', json, strict, timeout, preamble: attaching ? 'starti' : null }).catch(err => {
          puts(`${name}: ${err?.message ?? err}\n`);
          exit(1);
        });
        break;
      }
      puts(`${name} (debugging ${interpreter}) -- type "help" for a list of commands.\n`);
      StartREPL(dbg);
      if(attaching) dbg.execute('starti').catch(err => dbg.print(`${err?.message ?? err}`));
      break;

    case 'gui':
      import('./gui/main.js')
        .then(({ StartGUI }) => {
          StartGUI(dbg);
          if(attaching) dbg.execute('starti').catch(err => dbg.print(`${err?.message ?? err}`));
        })
        .catch(err => {
          puts(`${name}: cannot start gui: ${err.message}\n`);
          exit(1);
        });
      break;

    case 'dap':
      StartDAP(dbg);
      break;

    case 'server':
      StartServer(dbg, { port, host, logFile }).catch(err => {
        puts(`${name}: cannot start server: ${err.message}\n`);
        exit(1);
      });
      break;

    default:
      puts(`${name}: unknown mode '${mode}' (repl, server, gui, dap)\n`);
      exit(1);
  }
  }
}

main(...process.argv.slice(2));
