/**
 * debugger.js — the headless Debugger model: gdb-style command interpreter
 * and a scriptable API on top of the engine's debugger protocol.
 *
 * ```js
 * import { Debugger } from 'qjs-debugger';
 *
 * const dbg = new Debugger({ interpreter: 'qjsm', quiet: true });
 * dbg.on('stopped', stop => console.log(stop.reason, stop.file, stop.line));
 * await dbg.launch('script.js', ['arg']);        // stops at entry
 * await dbg.break('script.js:3');
 * const stop = await dbg.continue();             // { type: 'stopped', ... }
 * console.log((await dbg.eval('a')).value);
 * await dbg.continue();                          // { type: 'exited', code: 0 }
 * ```
 *
 * All output goes through injected sinks (print, printRaw, emit), so the same
 * class backs the terminal REPL, batch mode, the GUI and library users.
 */
import { readFileSync } from 'fs';
import * as io from 'io';
import * as os from 'os';
import { read as osRead, setReadHandler } from 'os';
import { exists, dirname, join, isAbsolute, resolve } from 'path';
import { exit, out as stdout } from 'std';
import { TextDecoder } from 'textcode';
import inspect from 'inspect';
import process from 'process';
import { outline } from './gui/outline.js';
import { EngineConnection, OwnAddress, StartEngine, RemoteAddress } from './engine-connection.js';
import { SocketTransport } from './transport.js';

/* where an externally started engine is expected, the address users type by hand */
export const DEFAULT_ADDRESS = '127.0.0.1:9901';

/* sockets' AsyncSocket looks its read/write handlers up on the global object */
globalThis.io ??= io;
globalThis.os ??= os;
globalThis.setTimeout ??= os.setTimeout;
globalThis.clearTimeout ??= os.clearTimeout;

/* a request racing the debuggee's death writes to a closed socket: that must
   fail with EPIPE, not kill the debugger */
try {
  os.signal(os.SIGPIPE, () => {});
} catch(e) {}

/* ------------------------------------------------------------------ *
 *  source scanning (simple RegExp, no parser)                         *
 * ------------------------------------------------------------------ */

const KEYWORDS = new Set(['if', 'else', 'for', 'while', 'do', 'switch', 'catch', 'return', 'typeof', 'new', 'function', 'in', 'of', 'case', 'delete', 'void', 'yield', 'await']);

/**
 * Scan one source file for function declarations. Returns a list of
 * { key, line } entries, where key is 'funcName' or
 * 'Class.prototype.methodName' ('Class.methodName' for statics).
 */
function ScanFunctions(text) {
  const entries = [];
  const lines = text.split('\n');
  const add = (key, line) => entries.push({ key, line });

  const reFunc = /(?:^|[\s;(,=])function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/;
  const reAssign = /(?:^|[\s;])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;
  const reClass = /\bclass\s+([A-Za-z_$][\w$]*)/;
  const reMethod = /^\s+(static\s+)?(?:async\s+)?(?:get\s+|set\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*{/;

  let currentClass = null;

  for(let i = 0; i < lines.length; i++) {
    const s = lines[i];
    const line = i + 1;
    let m;

    if((m = s.match(reClass))) currentClass = m[1];

    if((m = s.match(reFunc))) add(m[1], line);
    else if((m = s.match(reAssign))) add(m[1], line);
    else if(currentClass && (m = s.match(reMethod))) {
      const [, isStatic, name] = m;
      if(!KEYWORDS.has(name)) add(currentClass + (isStatic ? '.' : '.prototype.') + name, line);
    }

    /* closing brace at column 0 ends the class body (heuristic) */
    if(currentClass && /^}/.test(s) && !s.includes('{')) currentClass = null;
  }

  return entries;
}

/** Collect relative imports ('./x.js', '../y.js') of a source file. */
function ScanImports(file) {
  const found = [];
  let text;

  try {
    text = readFileSync(file, 'utf-8');
  } catch(e) {
    return found;
  }

  const reImport = /^\s*(?:import|export)\b[^'"]*['"](\.\.?\/[^'"]+)['"]/;

  for(const s of text.split('\n')) {
    const m = s.match(reImport);
    if(m) found.push(join(dirname(file), m[1]));
  }

  return found;
}

/* ------------------------------------------------------------------ *
 *  Debugger                                                           *
 * ------------------------------------------------------------------ */

export class Debugger {
  program = null;
  programArgs = [];
  breakpoints = []; /* { num, file, line, spec } */
  nextBpNum = 1;
  displays = []; /* { num, expr } — printed at every stop */
  nextDisplayNum = 1;
  identifiers = []; /* debuggee identifiers, refreshed at every stop (for completion) */
  valueCounter = 0;
  stopOnException = false;

  child = null;
  connection = null;
  session = null;
  stack = [];
  currentFrame = 0;
  busy = false;
  lastRepeat = null;
  definitions = new Map(); /* user command name -> its lines ('define') */
  #defining = null; /* { name, body } of an open definition */
  #depth = 0; /* commands running inside one another */
  #quit = false;

  listFile = null;
  listNext = null;

  watches = []; /* { num, expr, last } checked by stepping; with dataId (watch -l) by the engine */
  completion = true; /* refresh the identifier cache at every stop (tab completion; off for batch/library) */
  collectState = false; /* fill the 'stopped' record with stack + locals (json mode, library) */
  lastError = null; /* message of the failed command, set by #fail(); null when it succeeded */
  env = null; /* environment for the spawned debuggee (default: our own) */
  stdin = null; /* stdio for the debuggee's stdin: 'inherit' (default), 'ignore' or 'pipe' */
  captureOutput = false; /* opt-in: pipe the debuggee's stdout/stderr to printRaw and 'output' records; off: it writes to our terminal */
  exitCode = null; /* exit status of the debuggee after 'exited' (128+N for signal N) */
  lastStop = null; /* the most recent 'stopped' / 'exited' record */

  #sourceCache = new Map();
  #capturing = false; /* the running child's stdio is piped */
  #closed = null;
  #listeners = new Map();

  print = (...args) => console.log(...args);
  printRaw = (s, stream) => (stdout.puts(s), stdout.flush());
  emit = null; /* (obj) => {} — structured records: 'stopped', 'exited', 'output', 'result' (see doc/json-protocol.md) */
  onEvent = null; /* (kind: 'running' | 'stopped' | 'exited') => {} — for GUI views */
  echoSourceLine = true; /* print the stopped-at source line (off in GUI: the source pane shows it) */
  echoDisplays = true; /* print auto-displays at every stop (off in GUI: the watches pane shows them) */

  constructor({ interpreter = 'qjs', address = null, listen = true, transport = SocketTransport, quiet = false, captureOutput = quiet } = {}) {
    this.captureOutput = captureOutput; /* library (quiet) use has no terminal to inherit: captured by default */
    this.interpreter = interpreter;
    this.address = address;
    this.listen = listen; /* true: we accept, engine connects out; false: engine listens, we connect */
    this.transport = transport;
    this.attached = false; /* attached to a running process by pid: `run` can only continue it */
    this.external = false; /* don't spawn the debuggee: wait for (or connect to) a process started elsewhere */
    this.remote = false; /* that process has not run yet: it waits for us (target remote) */
    this.cwd = null; /* engine child's working directory; null: inherit ours */

    if(quiet) {
      /* library use: no text output; everything is reported through on()/emit */
      this.print = () => {};
      this.printRaw = () => {};
      this.collectState = true;
      this.completion = false;
    }
  }

  /* ---------------- events (library API) ---------------- */

  /** Subscribe to 'stopped', 'exited', 'output' or 'result' records; returns the unsubscribe function. */
  on(name, fn) {
    let set = this.#listeners.get(name);
    if(!set) this.#listeners.set(name, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }

  /** Report one structured record to the emit sink and to on() listeners (by its `type`). */
  report(record) {
    this.emit?.(record);
    for(const fn of [...(this.#listeners.get(record.type) ?? [])]) fn(record);
    return record;
  }

  /** Debuggee output: text to printRaw, structured to the 'output' record. */
  #output(data, stream) {
    this.printRaw(data, stream);
    if(this.emit || this.#listeners.has('output')) this.report({ type: 'output', stream, data });
  }

  /* flush the dead child's pipes; inherited stdio has nothing of ours to read */
  #drain(child) {
    if(!this.#capturing) return;
    drainOutput(child.stdout, s => this.#output(s, 'stdout'));
    drainOutput(child.stderr, s => this.#output(s, 'stderr'));
  }

  setProgram(file, args = []) {
    this.program = file;
    this.programArgs = args;
    if(!exists(file)) this.print(`warning: ${file}: No such file.`);
  }

  /* ---------------- command dispatch ---------------- */

  static aliases = {
    b: 'break',
    br: 'break',
    r: 'run',
    c: 'continue',
    cont: 'continue',
    n: 'next',
    s: 'step',
    se: 'set',
    fin: 'finish',
    bt: 'backtrace',
    where: 'backtrace',
    f: 'frame',
    p: 'print',
    l: 'list',
    i: 'info',
    d: 'delete',
    de: 'delete',
    en: 'enable',
    dis: 'disable',
    q: 'quit',
    u: 'up',
  };

  /* name: [method, help, repeatable] */
  static commands = {
    file: ['cmdFile', 'file FILE -- set the program to be debugged', false],
    run: ['cmdRun', 'run -- start the debugged program (r)', false],
    start: ['cmdStart', 'start -- run to a temporary breakpoint on main() (or the first statement)', false],
    starti: ['cmdStarti', 'starti -- run and stop at program entry', false],
    target: ['cmdTarget', 'target remote [HOST:]PORT -- debug a process started with --serve', false],
    break: ['cmdBreak', 'break [FILE:]LINE | FUNCTION | Class.prototype.method [if EXPR] -- set breakpoint (b)', false],
    trace: ['cmdTrace', 'trace LOCATION [if EXPR] [-- TEXT] -- print TEXT ({expr} is replaced by its value) at LOCATION and keep running', false],
    tbreak: ['cmdTbreak', 'tbreak LOCATION [if EXPR] -- set a one-shot breakpoint', false],
    condition: ['cmdCondition', 'condition NUM [EXPR] -- stop at breakpoint NUM only when EXPR is true; without EXPR make it unconditional', false],
    watch: ['cmdWatch', 'watch [-l] EXPR -- stop when EXPR changes, checked after every statement; -l OBJ.PROP: the engine watches that property of that object, exactly and without stepping', false],
    delete: ['cmdDelete', 'delete [NUM...] -- delete breakpoints and watchpoints (d)', false],
    enable: ['cmdEnable', 'enable [NUM...] -- enable breakpoints (en)', false],
    disable: ['cmdDisable', 'disable [NUM...] -- keep breakpoints but do not stop at them (dis)', false],
    ignore: ['cmdIgnore', 'ignore NUM COUNT -- pass breakpoint NUM the next COUNT times', false],
    catch: ['cmdCatch', 'catch [throw|off] -- stop on exceptions', false],
    continue: ['cmdContinue', 'continue -- resume execution (c)', true],
    next: ['cmdNext', 'next -- step over (n)', true],
    step: ['cmdStep', 'step -- step into (s)', true],
    finish: ['cmdFinish', 'finish -- step out of current function(fin)', true],
    advance: ['cmdAdvance', 'advance LOCATION -- run to LOCATION (starting the program if needed)', false],
    until: ['cmdUntil', 'until [LOCATION] -- run to LOCATION, or to a line past the current one', true],
    backtrace: ['cmdBacktrace', 'backtrace -- print call stack (bt, where)', false],
    frame: ['cmdFrame', 'frame [NUM] -- select stack frame (f)', false],
    up: ['cmdUp', 'up [N] -- select caller frame', true],
    down: ['cmdDown', 'down [N] -- select callee frame', true],
    print: ['cmdPrint', 'print EXPR -- evaluate expression in selected frame (p)', false],
    eval: ['cmdEval', 'eval EXPR -- like print, but the bare value only (no $N)', false],
    call: ['cmdCall', 'call EXPR -- evaluate EXPR (e.g. a function call), print the result unless undefined', false],
    echo: ['cmdEcho', 'echo TEXT -- print TEXT (\\n is a newline); marks positions in batch output', false],
    display: ['cmdDisplay', 'display [EXPR] -- print EXPR at every stop; alone: print all displays', false],
    undisplay: ['cmdUndisplay', 'undisplay [NUM...] -- remove auto-display expressions', false],
    list: ['cmdList', 'list [LOCATION] -- show source (l)', true],
    search: ['cmdSearch', 'search TEXT -- lines containing TEXT in the program and its imports; ignores case unless TEXT has capitals'],
    info: ['cmdInfo', 'info breakpoints|locals|closure|globals [all]|functions [TEXT]|frame|stack|display|source|sources|program -- closure: variables the function captures; globals: those the program defined (all: built-ins too); functions: those of the sources, whose name contains TEXT', false],
    set: ['cmdSet', 'set args ARG... | set var NAME=EXPR -- set program arguments or a variable', false],
    interrupt: ['cmdInterrupt', 'interrupt -- pause the running program', false],
    kill: ['cmdKill', 'kill -- kill the debugged program', false],
    quit: ['cmdQuit', 'quit [CODE] -- exit the debugger (q)', false],
    return: ['cmdReturn', 'return [EXPR] -- return EXPR from the current function now, without running the rest of it', false],
    source: ['cmdSource', 'source FILE -- run the debugger commands in FILE', false],
    define: ['cmdDefine', 'define NAME -- collect commands up to "end"; NAME then runs them ($arg0.. $argc: its arguments)', false],
    help: ['cmdHelp', 'help -- this list', false],
  };

  resolveCommand(word) {
    const { aliases, commands } = Debugger;
    if(aliases[word]) return aliases[word];
    if(commands[word]) return word;
    if(this.definitions.has(word)) return word;
    const matches = Object.keys(commands).filter(name => name.startsWith(word));
    if(matches.length == 1) return matches[0];
    if(matches.length > 1) throw new Error(`Ambiguous command "${word}": ${matches.join(', ')}.`);
    return null;
  }

  /**
   * Tab completion (REPL getCompletions contract: { tab, pos, ctx }): command
   * names, then per command their subcommands, debuggee identifiers (cached
   * at every stop) or source file and function names.
   */
  getCompletions(line, cursorPos) {
    const empty = { tab: [], pos: 0, ctx: {} };
    const before = line.slice(0, cursorPos);
    const words = (list, typed) => ({ tab: list.filter(w => w.startsWith(typed)).sort(), pos: typed.length, ctx: {} });
    const first = before.match(/^\s*([\w-]*)$/);
    if(first) return words([...Object.keys(Debugger.commands), ...this.definitions.keys()], first[1]);

    const m = before.match(/^\s*(\S+)\s+(.*)$/s);
    if(!m) return empty;

    const [, word, rest] = m;
    let name = null;
    try {
      name = this.resolveCommand(word);
    } catch(e) {}

    const sub = Debugger.subcommands[name];
    if(sub && !/\s/.test(rest)) return words(sub, rest);
    if(['enable', 'disable', 'delete', 'ignore', 'condition'].includes(name) && /^\d*$/.test(rest))
      return words(this.breakpoints.map(b => String(b.num)), rest);
    if(name == 'help') return words(Object.keys(Debugger.commands), rest);

    if(Debugger.expressionCommands.has(name) || (name == 'set' && /^var\s/.test(rest)) || (name == 'condition' && /^\d+\s/.test(rest)) || /\sif\s/.test(rest)) {
      const im = rest.match(/([A-Za-z_$][\w$]*)$/);
      return im ? words(this.identifiers, im[1]) : empty;
    }

    if(Debugger.locationCommands.has(name)) return words(this.#locationCandidates(), rest);

    return empty;
  }

  /* what Tab offers after a command */
  static subcommands = {
    info: ['breakpoints', 'locals', 'closure', 'globals', 'variables', 'functions', 'frame', 'stack', 'display', 'source', 'sources', 'program', 'args', 'watchpoints'],
    set: ['args', 'var'],
    catch: ['throw', 'off'],
  };
  /* globals of qjs and qjsm that are not native functions, left out of info globals */
  static builtinGlobals = new Set(
    'Infinity NaN undefined Math Reflect JSON Atomics globalThis global console performance scriptArgs builtins moduleList buildInfo scriptList scriptFile scriptDir __filename __dirname module os process Bun crypto Intl fetch Request Response Headers FormData WebSocket WebAssembly File Event CustomEvent DOMException'.split(' '),
  );
  static expressionCommands = new Set(['print', 'eval', 'call', 'display', 'watch', 'return']);
  static locationCommands = new Set(['break', 'tbreak', 'trace', 'advance', 'until', 'list']);

  #locationCandidates() {
    const candidates = new Set();

    for(const file of this.#sourceFiles()) {
      candidates.add(file);

      let text;
      try {
        text = readFileSync(file, 'utf-8');
      } catch(e) {
        continue;
      }

      for(const { key } of ScanFunctions(text)) candidates.add(key);
    }

    return [...candidates];
  }

  async execute(line) {
    if(this.#defining) return this.#defineLine(line);

    const [, word, rest = ''] = line.match(/^(\S+)(?:\s+(.*))?$/s);
    this.lastError = null;
    let name;
    try {
      name = this.resolveCommand(word);
    } catch(err) {
      this.lastError = err.message;
      this.report({ type: 'result', command: word, ok: false, error: err.message });
      throw err;
    }

    if(!name) {
      const message = `Undefined command: "${word}".  Try "help".`;
      this.print(message);
      this.report({ type: 'result', command: word, ok: false, error: message });
      this.lastError = message;
      return;
    }

    const user = this.definitions.get(name);
    const [method, , repeatable] = user ? [] : Debugger.commands[name];

    this.busy = true;
    this.#depth++;
    let data;
    try {
      data = await (user ? this.#runUser(user, rest.trim()) : this[method](rest.trim()));
    } catch(err) {
      this.lastError = `${err?.message ?? err}`;
      this.report({ type: 'result', command: name, ok: false, error: this.lastError });
      throw err;
    } finally {
      this.busy = --this.#depth > 0;
      /* set last: a script's own commands must not become the one to repeat */
      this.lastRepeat = repeatable ? line : null;
    }

    /* every command ends with exactly one 'result' record */
    if(this.lastError !== null) this.report({ type: 'result', command: name, ok: false, error: this.lastError });
    else this.report({ type: 'result', command: name, ok: true, ...data, type: 'result' });
  }

  /* ---------------- command files and user commands ---------------- */

  /** Run `lines` as commands, up to the first that fails or a 'quit'; `where` names them in the error */
  async #runLines(lines, where) {
    if(this.#depth > 16) return this.#fail(`Command nesting too deep in ${where}.`);
    this.#quit = false;

    for(let line of lines) {
      line = line.trim();
      if(line == '' || line[0] == '#') continue;

      await this.execute(line);
      if(this.lastError !== null || this.#quit) break;
    }

    if(this.#defining && this.lastError === null) this.#fail(`Missing "end" in ${where}.`);
    if(this.lastError !== null) this.#defining = null;
  }

  async cmdSource(arg) {
    if(!arg) return this.#fail('source needs a file name.');

    let text;
    try {
      text = readFileSync(arg, 'utf-8');
    } catch(e) {
      return this.#fail(`${arg}: cannot open command file`);
    }

    await this.#runLines(text.split('\n'), arg);
    return { file: arg };
  }

  cmdDefine(arg) {
    if(!/^[A-Za-z_][\w-]*$/.test(arg)) return this.#fail('define needs a name.');
    if(Debugger.commands[arg] || Debugger.aliases[arg]) return this.#fail(`"${arg}" is a built-in command.`);

    this.#defining = { name: arg, body: [] };
    this.print(`Type commands for definition of "${arg}", one per line, ending with "end".`);
    return { name: arg };
  }

  /* a line typed while a definition is open: not a command yet */
  #defineLine(line) {
    this.lastError = null;
    this.lastRepeat = null;

    if(line.trim() == 'end') {
      this.definitions.set(this.#defining.name, this.#defining.body);
      this.#defining = null;
    } else if(line.trim()) this.#defining.body.push(line.trim());

    /* a client waits for one 'result' per line it sends */
    this.report({ type: 'result', command: 'define', ok: true });
  }

  async #runUser(body, args) {
    const argv = args ? args.split(/\s+/) : [];
    const expand = line => line.replace(/\$arg(\d)/g, (m, i) => argv[i] ?? m).replace(/\$argc\b/g, argv.length);

    await this.#runLines(body.map(expand), 'the definition');
  }

  /** Print an error message (as the REPL always did) and mark the running command as failed. */
  #fail(message) {
    this.print(message);
    this.lastError = message;
  }

  /* ---------------- target lifecycle ---------------- */

  /**
   * launchEngine: low-level start. Spawns (or waits for) the debuggee, connects the
   * session and returns the engine's raw 'entry' stop event; null when the
   * program ended before it. Use launch() for the structured API.
   */
  async launchEngine() {
    this.#sourceCache.clear();
    this.exitCode = null;

    const args = [this.program, ...this.programArgs];

    /* without an address of the user's, a spawned debuggee gets a port of our own */
    const pick = this.address == null && !this.external;
    if(this.external) this.address ??= DEFAULT_ADDRESS;

    const spawnEngine = () => {
      const { child } = StartEngine(args, this.address, {
        listen: !this.listen,
        interpreter: this.interpreter,
        env: { ...(this.env ?? process.env), QUICKJS_DEBUG_KEEP_SOURCE: '1' },
        stdin: this.stdin ?? 'inherit',
        capture: this.captureOutput,
        cwd: this.cwd ?? undefined,
      });
      this.child = child;
      this.#capturing = this.captureOutput;

      if(this.#capturing) {
        forwardOutput(child.stdout, s => this.#output(s, 'stdout'));
        forwardOutput(child.stderr, s => this.#output(s, 'stderr'));
      }
    };

    for(let tries = 0; ; tries++) {
      if(pick) this.address = OwnAddress();

      try {
        if(this.external) {
          /* placeholder so the rest of the model treats us as "running" */
          this.child = { external: true };
          if(this.listen) {
            this.print(`Waiting for a debuggee to connect to ${this.address}`);
            this.print(`  (start it with QUICKJS_DEBUG_ADDRESS=${this.address})`);
            this.connection = await EngineConnection.accept(this.address, { transport: this.transport });
          } else {
            this.connection = await EngineConnection.connect(this.address, { transport: this.transport });
          }
        } else if(this.listen) {
          /* the engine connects out without retrying: spawn it only once
             the transport reports the listener is bound */
          this.connection = await EngineConnection.accept(this.address, { transport: this.transport, listening: spawnEngine });
        } else {
          spawnEngine();
          this.connection = await EngineConnection.connect(this.address, { transport: this.transport });
        }
      } catch(err) {
        this.child?.kill?.();
        this.child = null;
        /* a port of ours that somebody else holds: the listener fails before anything is spawned */
        if(!pick || tries >= 9) throw err;
        continue;
      }

      break;
    }

    this.#closed = new Promise(resolve => {
      this.connection.onclose = () => resolve({ closed: true });
    });

    this.session = this.connection.attachSession({ timeout: 0 });

    /* the engine stops at 'entry' as soon as it attaches */
    const entry = await Promise.race([this.session.waitEvent('stopped'), this.#closed]);
    if(entry?.closed) {
      this.#terminated();
      return null;
    }

    if(this.stopOnException) this.session.stopOnException(true);
    for(const bp of this.breakpoints) delete bp.hits; /* counted per run */
    for(const file of new Set(this.breakpoints.map(b => b.file))) this.#sendBreakpoints(file);

    return entry;
  }

  /**
   * toProgramEntry: qjsm evaluates modules of its own before the script, so the entry stop can
   * be in one of them; runs on to the script's first statement. Returns the event of the stop
   * arrived at: `entry` itself when nothing had to be done, null when the debuggee ended.
   */
  async toProgramEntry(entry) {
    /* a remote debuggee was started elsewhere: the engine knows the name of its script */
    if(this.remote) {
      const body = await this.session.evaluate('scriptArgs[0]').catch(() => null);
      const name = body?.result ?? body?.value;
      if(typeof name == 'string' && exists(name)) this.program = name;
    }

    const { program } = this;
    if(!program || (this.external && !this.remote) || !exists(program)) return entry;

    const inProgram = f => !!f?.filename && (f.filename == program || resolve(f.filename) == resolve(program));
    const [top] = await this.session.stackTrace();
    if(inProgram(top)) return entry;

    /* nothing is loaded yet that could tell which line comes first: break on every one */
    const lines = readFileSync(program, 'utf-8').split('\n');
    this.session.breakpoints(
      program,
      lines.map((_, i) => ({ line: i + 1 })),
    );
    this.stack = [];
    const stop = await this.#nextStop('continue');
    if(!stop) return null;
    this.#sendBreakpoints(program);

    /* a breakpoint of the user's (in a module the script imports, say) or an exception came first */
    const arrived = stop.ev.reason == 'breakpoint' && !stop.held?.length && inProgram(this.stack[0]);
    return arrived ? { ...stop.ev, reason: 'entry' } : stop.ev;
  }

  /**
   * adopt: take over a debug session somebody else owns (the server adapter's),
   * as if launchEngine() had connected it: the command interpreter works on the
   * shared engine while the owner keeps routing requests and events.
   * Waits for the entry stop; with runToMain, runs on to main() like `start`.
   */
  async adopt(session, { runToMain = false } = {}) {
    this.#sourceCache.clear();
    this.exitCode = null;
    this.child = { external: true };
    this.session = session;
    this.#closed = new Promise(resolve => session.on('aborted', () => resolve({ closed: true })));

    const entry = await Promise.race([session.waitEvent('stopped'), this.#closed]);
    if(entry?.closed) return this.#terminated();

    if(this.stopOnException) session.stopOnException(true);
    for(const file of new Set(this.breakpoints.map(b => b.file))) this.#sendBreakpoints(file);

    const loc = runToMain && this.program && this.#findFunctionIn(this.program, 'main');
    if(!loc) {
      const ev = await this.toProgramEntry(entry);
      return ev ? this.#onStopped(ev, null, false) : this.#terminated();
    }

    this.stack = await session.stackTrace();
    const bp = { num: this.nextBpNum++, ...loc, spec: 'main', temp: true };
    this.breakpoints.push(bp);
    this.print(`Temporary breakpoint ${bp.num} at ${bp.file}:${bp.line}`);
    this.#sendBreakpoints(bp.file);
    return this.#resume('continue');
  }

  /* signal name -> number, for the 128+N exit status of a killed debuggee */
  static signals = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGABRT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGSEGV: 11, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15 };

  #terminated() {
    if(!this.child) return this.lastStop;

    const status = this.child.wait?.();
    const pid = this.child.pid;
    const signal = status?.signalCode ?? null;
    const code = signal != null ? 128 + (typeof signal == 'number' ? signal : (Debugger.signals[signal] ?? 127)) : (status?.exitCode ?? 0);

    this.#drain(this.child);

    if(this.child.external) this.print('[Debuggee disconnected]');
    else if(signal != null) this.print(`[Inferior (process ${pid}) killed by signal ${signal}]`);
    else if(status?.exitCode) this.print(`[Inferior (process ${pid}) exited with code ${status.exitCode}]`);
    else this.print(`[Inferior (process ${pid}) exited normally]`);

    this.exitCode = this.child.external ? null : code;
    /* an engine watch belongs to an object of the process that is gone */
    for(const w of this.watches.filter(w => w.dataId)) this.print(`Watchpoint ${w.num}: ${w.expr} deleted, its object is gone.`);
    this.watches = this.watches.filter(w => !w.dataId);
    this.connection?.close();
    this.child = this.connection = this.session = null;
    this.stack = [];
    this.currentFrame = 0;
    this.identifiers = [];
    this.onEvent?.('exited');

    const record = { type: 'exited', code, signal, ...(pid !== undefined ? { pid } : {}) };
    this.lastStop = record;
    return this.report(record);
  }

  /**
   * #resumeOnce: send one resuming request and wait for the next stop event
   * (the raw event), or null when the program ended instead.
   */
  async #resumeOnce(command) {
    this.onEvent?.('running');
    const stopped = this.session.waitEvent('stopped');

    try {
      await this.session.request(command);
    } catch(e) {
      /* rejected by session.abort() when the program exits mid-request */
    }

    const ev = await Promise.race([stopped, this.#closed]);
    return ev?.closed ? null : ev;
  }

  /** breakpoints set on the location of frame f */
  #breakpointsAt(f) {
    return this.breakpoints.filter(b => !b.disabled && b.file == f?.filename && b.line == f?.line);
  }

  /** whether a value returned by the engine's evaluate counts as true */
  static truthy(body) {
    const v = body?.result ?? body?.value;
    switch (body?.type) {
      case 'undefined':
      case 'null':
        return false;
      case 'boolean':
        return v === true || v == 'true';
      case 'integer':
      case 'float':
        return +v != 0 && v != 'NaN';
      case 'bigint':
        return v != '0n';
      case 'string':
        return v !== '';
      default:
        return true;
    }
  }

  async #conditionHolds(bp) {
    try {
      return Debugger.truthy(await this.session.evaluate(bp.condition, 0));
    } catch(e) {
      this.print(`Error in testing condition for breakpoint ${bp.num}: ${e.message}`);
      return true; /* stop, like gdb */
    }
  }

  /** `{expr}` in a tracepoint's text replaced by its value in the top frame; a failing expr gives `<error: ...>` */
  async #expandTrace(text) {
    let out = '';

    for(const part of text.split(/(\{[^{}]*\})/)) {
      if(!/^\{[^{}]+\}$/.test(part)) {
        out += part;
        continue;
      }

      try {
        const body = await this.session.evaluate(part.slice(1, -1), 0);
        out += `${body?.result ?? body?.value}`;
      } catch(e) {
        out += `<error: ${e.message}>`;
      }
    }

    return out;
  }

  /** a tracepoint was reached: print its line, report a 'trace' record, count the hit; the program keeps running */
  async #tracepointHit(bp, f) {
    bp.hits = (bp.hits ?? 0) + 1;

    const text = bp.text != null ? await this.#expandTrace(bp.text) : '';
    this.print(`Trace ${bp.num}, ${f.name ?? '??'} () at ${f.filename ?? '??'}:${f.line ?? '?'}${bp.text != null ? ': ' + text : ''}`);
    this.report({ type: 'trace', breakpoint: bp.num, text, ...Debugger.frameRecord(f, 0) });
  }

  /* the watched expression's current text; an exception (out of scope, not yet initialised) leaves the old value */
  async #watchValue(w) {
    try {
      const body = await this.session.evaluate(w.expr, 0);
      const text = `${body?.result ?? body?.value}`;
      if(body?.type == 'object' && /^[A-Za-z]*Error\b/.test(text)) return w.last ?? '<unavailable>';
      return text;
    } catch(e) {
      return w.last ?? '<unavailable>';
    }
  }

  /* the engine watchpoint behind a 'data breakpoint' stop; null when it is none of ours */
  async #dataWatchHit(hits) {
    const own = this.watches.filter(w => w.dataId);

    if(hits) {
      for(const h of hits) {
        const w = own.find(w => w.dataId == h.dataId);
        if(w) return { num: w.num, expr: w.expr, old: `${h.old}`, new: (w.last = `${h.new}`) };
      }
      return null;
    }

    /* an engine without 'hits' in the event: read the values again. One that is
       out of scope here cannot be seen to differ, a single watch needs no look */
    for(const w of own) {
      const now = await this.#watchValue(w),
        old = w.last;
      w.last = now;
      if(now !== old || own.length == 1) return { num: w.num, expr: w.expr, old, new: now };
    }
    return null;
  }

  /** the first software watchpoint whose value changed since the last stop, updated in place */
  async #changedWatch() {
    let hit = null;
    for(const w of this.watches) {
      if(w.dataId) continue;
      const now = await this.#watchValue(w);
      if(w.last === undefined) w.last = now;
      else if(now !== w.last && !hit) hit = { num: w.num, expr: w.expr, old: w.last, new: now };
      w.last = now;
    }
    return hit;
  }

  /**
   * #nextStop: resume with `command` until a stop worth reporting. Skips
   * breakpoints whose `if` condition is false and, while watchpoints
   * exist, steps statement by statement (`next`) instead of continuing. Returns { ev, watch } or
   * null when the program ended.
   */
  async #nextStop(command, arrived = null) {
    const stepping = command != 'continue';
    const request = command;
    const from = { depth: this.stack.length, file: this.stack[0]?.filename, line: this.stack[0]?.line };
    let resumed = false; /* the engine's step is one of ours, after such a breakpoint */

    for(;;) {
      /* engine watches report by themselves, the others are checked after every statement */
      const watching = this.watches.some(w => !w.dataId);
      /* `arrived`: a stop that another request led to, judged like any other */
      const ev = arrived ?? (await this.#resumeOnce(watching && !stepping ? 'next' : command));
      arrived = null;
      if(!ev) return null;

      this.stack = await this.session.stackTrace();
      this.currentFrame = 0;
      const f = this.stack[0];

      if(ev.reason == 'data breakpoint') {
        const watch = await this.#dataWatchHit(ev.hits);
        if(watch) return { ev: { ...ev, reason: 'watchpoint' }, watch };
      }

      if(watching) {
        const watch = await this.#changedWatch();
        if(watch) return { ev: { ...ev, reason: 'watchpoint' }, watch };
      }

      if(ev.reason == 'breakpoint') {
        const hits = this.#breakpointsAt(f);
        let hold = !hits.length;
        const held = [];
        for(const bp of hits) {
          if(bp.condition && !(await this.#conditionHolds(bp))) continue;
          if(bp.ignore > 0) {
            bp.ignore--;
            bp.hits = (bp.hits ?? 0) + 1;
          } else if(bp.trace) await this.#tracepointHit(bp, f);
          else {
            bp.hits = (bp.hits ?? 0) + 1;
            hold = true;
            held.push(bp);
          }
        }
        if(held.length) return { ev, watch: null, held };
        if(!hold) {
          /* the engine dropped the step when it hit the breakpoint */
          command = stepping ? this.#resumeStep(request, from) : 'continue';
          resumed = true;
          if(command) continue;
          return { ev: { ...ev, reason: 'step' }, watch: null };
        }
      } else if(watching && !stepping && /^step/i.test(ev.reason ?? '')) {
        continue; /* an internal single-step of a watched continue */
      } else if(resumed && /^step/i.test(ev.reason ?? '') && (command = this.#resumeStep(request, from))) continue;

      return { ev, watch: null };
    }
  }

  /* how to go on with the step `request`, begun at `from`, from a breakpoint that does not hold; null: it has arrived */
  #resumeStep(request, from) {
    const depth = this.stack.length,
      f = this.stack[0];

    if(depth < from.depth) return null;
    if(request == 'stepOut') return 'stepOut';

    /* 'next' inside a call: back out of it first */
    if(request == 'next' && depth > from.depth) return 'stepOut';

    return depth == from.depth && f.filename == from.file && f.line == from.line ? request : null;
  }

  /** resume with `command` and report the next stop or exit; returns its record (null if nothing runs) */
  async #resume(command) {
    if(!this.session) {
      this.#fail('The program is not being run.');
      return null;
    }

    const stop = await this.#nextStop(command);
    if(!stop) return this.#terminated();

    return this.#onStopped(stop.ev, stop.watch, true, stop.held);
  }

  /** shape of a frame in records */
  static frameRecord(f, index) {
    return { frame: f.id ?? index, function: f.name ?? null, file: f.filename ?? null, line: f.line ?? null };
  }

  async #locals(frame) {
    try {
      const vars = await this.session.variables([frame, 1]);
      return (vars ?? []).filter(v => /^[A-Za-z_$#]/.test(v.name)).map(v => ({ name: v.name, value: v.value, type: v.type }));
    } catch(e) {
      return [];
    }
  }

  async #onStopped(ev, watch = null, haveStack = true, held = []) {
    if(!haveStack) this.stack = await this.session.stackTrace();
    this.currentFrame = 0;

    const f = this.stack[0] ?? {};
    this.listFile = f.filename ?? this.listFile;
    this.listNext = null;

    const reason = /^step/i.test(ev.reason ?? '') ? 'step' : (ev.reason ?? 'unknown');
    let hitBp = null;

    if(reason == 'step') {
      /* stepping: gdb prints just the new source line */
      if(this.echoSourceLine && !this.#printSourceLine(f.filename, f.line)) this.#printFrame(f);
    } else {
      let prefix = '';
      if(reason == 'breakpoint') {
        /* report the first that held; every one-shot among them is used up */
        const here = held.length ? held : this.#breakpointsAt(f).filter(b => !b.trace);
        const bp = here[0];
        if(bp) {
          hitBp = bp;
          prefix = `${bp.temp ? 'Temporary breakpoint' : 'Breakpoint'} ${bp.num}, `;

          if(here.some(b => b.temp)) {
            this.breakpoints = this.breakpoints.filter(b => !(b.temp && here.includes(b)));
            this.#sendBreakpoints(bp.file);
          }
        }
      } else if(reason == 'exception') prefix = 'Stopped on exception, ';
      else if(reason == 'pause') prefix = 'Program interrupted, ';
      else if(reason == 'watchpoint') {
        this.print(`\nWatchpoint ${watch.num}: ${watch.expr}\n\nOld value = ${watch.old}\nNew value = ${watch.new}`);
        prefix = '';
      }

      this.print(`${prefix}${f.name ?? '??'} () at ${f.filename ?? '??'}:${f.line ?? '?'}`);
      if(this.echoSourceLine) this.#printSourceLine(f.filename, f.line);
    }

    if(this.echoDisplays) await this.#showDisplays();

    const record = { type: 'stopped', reason, ...(hitBp ? { breakpoint: hitBp.num } : {}), ...(watch ? { watchpoint: watch } : {}), ...Debugger.frameRecord(f, 0) };

    if(this.collectState) {
      const lines = this.#sourceLines(f.filename);
      if(lines && f.line >= 1 && f.line <= lines.length) record.source = lines[f.line - 1];
      record.stack = this.stack.map(Debugger.frameRecord);
      record.locals = await this.#locals(f.id ?? 0);
      if(this.displays.length) record.displays = await this.#displayValues();
    }

    this.lastStop = record;

    /* fill the completion cache in the background; the prompt need not wait */
    if(this.completion) this.#refreshIdentifiers().catch(() => {});

    this.onEvent?.('stopped');
    return this.report(record);
  }

  async #refreshIdentifiers() {
    if(!this.session || !this.stack.length) {
      this.identifiers = [];
      return;
    }

    const frame = this.stack[this.currentFrame]?.id ?? 0;
    const names = new Set();

    for(const scope of [1, 2, 0] /* local, closure, global */) {
      try {
        const vars = await this.session.variables([frame, scope]);
        for(const v of vars ?? []) if(/^[A-Za-z_$][\w$]*$/.test(v.name)) names.add(v.name);
      } catch(e) {}
    }

    this.identifiers = [...names];
  }

  interrupt() {
    this.session?.request('pause').catch(() => {});
  }

  /* ---------------- breakpoints ---------------- */

  /* the engine scans pc2line forward and expects the list sorted by line */
  #sendBreakpoints(file) {
    this.session?.breakpoints(
      file,
      this.breakpoints
        .filter(b => b.file == file && !b.disabled)
        .map(b => ({ line: b.line }))
        .sort((a, b) => a.line - b.line),
    );
  }

  /** Public accessor for GUI views (file picker). */
  sourceFiles() {
    return this.#sourceFiles();
  }

  /** All source files reachable from the program via relative imports. */
  #sourceFiles() {
    const files = [];
    const seen = new Set();
    const queue = [];

    if(this.program) queue.push(this.program);
    for(const f of this.stack) if(f.filename) queue.push(f.filename);

    while(queue.length) {
      const file = queue.shift();
      const key = resolve(file); /* one file, however it is spelled (relative, absolute, a/../b) */
      if(seen.has(key)) continue;
      seen.add(key);
      if(!exists(file)) continue;
      files.push(file);
      queue.push(...ScanImports(file));
    }

    return files;
  }

  /* a function declared as `function f(a) {` breaks on its first body line;
     the declaration line itself also runs when the enclosing scope is entered */
  #entryLine(file, line) {
    const lines = this.#sourceLines(file);
    if(!lines || !/\{\s*$/.test(lines[line - 1] ?? '')) return line;

    for(let n = line; n < lines.length; n++) {
      const text = lines[n].trim();
      /* `let a, b;` without initializers compiles to no code, a breakpoint there never fires */
      if(text && !text.startsWith('//') && !/^(?:let|var)\s+[\w$]+(?:\s*,\s*[\w$]+)*\s*;?\s*(?:\/\/.*)?$/.test(text)) return n + 1;
    }
    return line;
  }

  #findFunctionIn(file, name) {
    let text;
    try {
      text = readFileSync(file, 'utf-8');
    } catch(e) {
      return null;
    }

    for(const { key, line } of ScanFunctions(text)) if(key == name) return { file, line: this.#entryLine(file, line) };
    return null;
  }

  #findFunction(name) {
    const matches = [];

    for(const file of this.#sourceFiles()) {
      let text;
      try {
        text = readFileSync(file, 'utf-8');
      } catch(e) {
        continue;
      }

      for(const { key, line } of ScanFunctions(text)) if(key == name) matches.push({ file, line: this.#entryLine(file, line) });
    }

    /* bare method name: fall back to Class.prototype.name */
    if(!matches.length && !name.includes('.')) {
      const suffix = '.prototype.' + name;
      for(const file of this.#sourceFiles()) {
        let text;
        try {
          text = readFileSync(file, 'utf-8');
        } catch(e) {
          continue;
        }
        for(const { key, line } of ScanFunctions(text)) if(key.endsWith(suffix)) matches.push({ file, line: this.#entryLine(file, line) });
      }
    }

    return matches[0] ?? null;
  }

  /* the engine names the entry script as given on its command line but
     imported modules by absolute path, and matches breakpoint files
     verbatim: `lib/a.js` has to become `/cwd/lib/a.js` unless it is the
     program or a file already seen in a stack frame */
  engineName(file) {
    if(file == this.program || this.stack.some(f => f.filename == file) || !exists(file)) return file;
    if(this.program && resolve(file) == resolve(this.program)) return this.program;
    return isAbsolute(file) ? file : resolve(file);
  }

  resolveLocation(spec) {
    let m;

    if((m = spec.match(/^(.+):(\d+)$/))) return { file: this.engineName(m[1]), line: +m[2] };

    if(/^\d+$/.test(spec)) {
      const file = this.stack[this.currentFrame]?.filename ?? this.program;
      if(!file) throw new Error('No default source file.');
      return { file, line: +spec };
    }

    return this.#findFunction(spec);
  }

  /* ---------------- commands ---------------- */

  cmdFile(arg) {
    if(!arg) {
      this.print(this.program ? `Program: ${this.program}` : 'No executable file now.');
      return { program: this.program };
    }
    this.setProgram(arg);
    return { program: this.program };
  }

  /**
   * cmdTarget: `target remote [HOST:]PORT`, debug a process that waits for us (--serve, or
   * QUICKJS_DEBUG_LISTEN_ADDRESS); stops at its first statement, then `continue` runs it.
   */
  async cmdTarget(arg) {
    const address = RemoteAddress(/^(?:extended-)?remote\s+(\S+)$/.exec(arg.trim())?.[1]);
    if(!address) {
      this.#fail('usage: target remote [HOST:]PORT');
      return;
    }
    if(this.session) {
      this.#fail('A program is being debugged. Use "kill" first.');
      return;
    }

    this.setRemote(address);
    return this.cmdStarti('');
  }

  /** setRemote: the next start connects to the process waiting on `address` */
  setRemote(address) {
    Object.assign(this, { address, listen: false, external: true, remote: true, attached: true });
  }

  /** attached to a process: it is already, so run/start mean continue */
  #attachedContinue() {
    this.print('Attached to a process: continuing (run and start only launch a program).');
    return this.cmdContinue();
  }

  async cmdRun(arg) {
    if(this.attached && this.session) return this.#attachedContinue();
    return this.#outcome(await this.#start(arg, true));
  }

  async cmdStart(arg) {
    if(this.attached && this.session) return this.#attachedContinue();
    /* gdb semantics: temporary breakpoint on main() and run. Without a
       main() in the primary source, stop at the first top-level
       statement instead (the entry stop). */
    const loc = this.program && this.#findFunctionIn(this.program, 'main');
    if(!loc) return this.cmdStarti(arg);

    const bp = { num: this.nextBpNum++, ...loc, spec: 'main', temp: true };
    this.breakpoints.push(bp);
    this.print(`Temporary breakpoint ${bp.num} at ${bp.file}:${bp.line}`);
    this.#sendBreakpoints(bp.file);

    return this.#outcome(await this.#start(arg, true));
  }

  async cmdStarti(arg) {
    return this.#outcome(await this.#start(arg, false));
  }

  /** the outcome of a resuming command: the final state as a result payload */
  #outcome(record) {
    if(!record) return {};
    if(record.type == 'exited') return { state: 'exited', code: record.code, signal: record.signal };
    return { state: 'stopped', reason: record.reason, file: record.file, line: record.line, function: record.function };
  }

  async #start(arg, resume) {
    if(!this.program && !this.external) {
      this.#fail('No executable file specified.\nUse the "file" command.');
      return null;
    }

    if(this.session) this.cmdKill('');
    if(arg) this.programArgs = splitArgs(arg);

    if(!this.external) this.print(`Starting program: ${this.interpreter} ${[this.program, ...this.programArgs].join(' ')}`);
    this.onEvent?.('running');

    const entry = await this.launchEngine();
    if(!entry) return this.lastStop;

    if(resume) return this.#resume('continue');
    const ev = await this.toProgramEntry(entry);
    return ev ? this.#onStopped(ev, null, false) : this.#terminated();
  }

  /** shape of a breakpoint in records */
  static breakpointRecord(b) {
    return { num: b.num, file: b.file, line: b.line, spec: b.spec, ...(b.trace ? { trace: true, ...(b.text != null ? { text: b.text } : {}) } : {}), ...(b.trace || b.hits ? { hits: b.hits ?? 0 } : {}), ...(b.disabled ? { disabled: true } : {}), ...(b.ignore ? { ignore: b.ignore } : {}), ...(b.condition ? { condition: b.condition } : {}), ...(b.temp ? { temp: true } : {}) };
  }

  /**
   * break: set a breakpoint; returns its record, null when the location is unknown
   * (the error is printed and recorded like a failed command).
   *
   * ```js
   * dbg.break('d.js:3');                   // file:line
   * dbg.break('f', { condition: 'a > 5' }) // function name, only when a > 5
   * ```
   */
  break(spec, { condition, temp = false, trace = false, text } = {}) {
    if(!spec) {
      const f = this.stack[this.currentFrame];
      if(!f) {
        this.#fail('No default breakpoint location.');
        return null;
      }
      spec = `${f.filename}:${f.line}`;
    }

    const loc = this.resolveLocation(spec);
    if(!loc) {
      this.#fail(`Function "${spec}" not defined.`);
      return null;
    }

    const bp = { num: this.nextBpNum++, ...loc, spec, ...(condition ? { condition } : {}), ...(temp ? { temp: true } : {}), ...(trace ? { trace: true, text } : {}) };
    this.breakpoints.push(bp);
    this.print(`${trace ? 'Tracepoint' : temp ? 'Temporary breakpoint' : 'Breakpoint'} ${bp.num} at ${bp.file}:${bp.line}${condition ? ` if ${condition}` : ''}`);
    this.#sendBreakpoints(bp.file);
    return Debugger.breakpointRecord(bp);
  }

  /** `LOCATION [if EXPR]` split into the break() arguments */
  static parseBreak(arg) {
    const m = arg.match(/^(.*?)\s*\bif\s+(.+)$/s);
    return m ? [m[1].trim(), { condition: m[2].trim() }] : [arg, {}];
  }

  cmdBreak(arg) {
    const [spec, options] = Debugger.parseBreak(arg);
    const breakpoint = this.break(spec, options);
    return breakpoint ? { breakpoint } : undefined;
  }

  /**
   * trace: a breakpoint that does not stop: it prints its text and the program runs on.
   *
   * ```js
   * dbg.trace('f.js:10', { text: 'a={a} b={b}' });  // {expr} is evaluated in the top frame
   * dbg.trace('g', { condition: 'n > 3' });         // function name, just the location line
   * ```
   */
  trace(spec, options = {}) {
    return this.break(spec, { ...options, trace: true });
  }

  /** `trace LOCATION [if EXPR] [-- TEXT]` */
  cmdTrace(arg) {
    const m = arg.match(/^(.*?)(?:\s+--\s(.*))?$/s);
    const [spec, options] = Debugger.parseBreak(m[1]);
    const breakpoint = this.trace(spec, { ...options, ...(m[2] != null ? { text: m[2] } : {}) });
    return breakpoint ? { breakpoint } : undefined;
  }

  cmdTbreak(arg) {
    const [spec, options] = Debugger.parseBreak(arg);
    const breakpoint = this.break(spec, { ...options, temp: true });
    return breakpoint ? { breakpoint } : undefined;
  }

  /**
   * condition: set, change or (empty EXPR) remove the condition of breakpoint NUM.
   * Conditions live in the debugger (see #nextStop), so the engine is not told.
   * While stopped, EXPR is tried once in the selected frame: a SyntaxError is
   * refused; other errors (a variable only the breakpoint's scope has) are accepted.
   * Returns the breakpoint record, null on failure.
   */
  async condition(num, expr = '') {
    const bp = this.breakpoints.find(b => b.num == num);
    if(!bp) {
      this.#fail(`No breakpoint number ${num}.`);
      return null;
    }

    expr = expr.trim();

    if(!expr) {
      delete bp.condition;
      this.print(`Breakpoint ${bp.num} now unconditional.`);
    } else {
      if(this.session && this.stack.length) {
        try {
          const r = await this.eval(expr);
          if(r.exception && /SyntaxError/.test(r.text)) {
            this.#fail(`Bad breakpoint condition: ${r.text}`);
            return null;
          }
        } catch(e) {}
      }

      bp.condition = expr;
      this.print(`Breakpoint ${bp.num}: if ${expr}`);
    }

    return Debugger.breakpointRecord(bp);
  }

  async cmdCondition(arg) {
    const m = arg.match(/^(\d+)(?:\s+(.*))?$/s);
    if(!m) {
      this.#fail(arg ? `Bad breakpoint argument: '${arg}'` : 'Argument required (breakpoint number).');
      return;
    }

    const breakpoint = await this.condition(+m[1], m[2] ?? '');
    return breakpoint ? { breakpoint } : undefined;
  }

  tbreak(spec, options = {}) {
    return this.break(spec, { ...options, temp: true });
  }

  cmdWatch(arg) {
    const location = arg.match(/^(?:-l|-location)\s+(.*)$/s);
    if(location) return this.#watchLocation(location[1].trim());

    if(!arg) {
      this.#fail('Argument required (expression to watch).');
      return;
    }

    const w = { num: this.nextBpNum++, expr: arg, last: undefined };
    this.watches.push(w);
    this.print(`Watchpoint ${w.num}: ${arg}`);

    /* take the initial value now when stopped, else at the first stop */
    if(this.session && this.stack.length) return this.#watchValue(w).then(v => ((w.last = v), { watchpoint: { num: w.num, expr: w.expr, value: v } }));
    return { watchpoint: { num: w.num, expr: w.expr } };
  }

  /* a request that an engine without the feature never answers */
  async #optionalRequest(command, args) {
    try {
      return (await this.session.request(command, args, 3000)).body ?? {};
    } catch(e) {
      if(/timed out/.test(e.message)) return null;
      throw e;
    }
  }

  async #sendDataWatches() {
    if(this.session) await this.#optionalRequest('setDataBreakpoints', { breakpoints: this.watches.filter(w => w.dataId).map(w => ({ dataId: w.dataId })) });
  }

  /* watch -l: have the engine watch one property of one object (gdb's watch of a location) */
  async #watchLocation(expr) {
    if(!this.#requireStopped()) return;

    const m = expr.match(/^(.*?)(?:\.([A-Za-z_$][\w$]*)|\[\s*(?:(\d+)|'([^']*)'|"([^"]*)")\s*\])$/s);
    const [object, name] = m ? [m[1], m[2] ?? m[3] ?? m[4] ?? m[5]] : [null, expr];
    if(!/^[\s\S]+$/.test(name) || (object === null && !/^[A-Za-z_$][\w$]*$/.test(expr))) return this.#fail('watch -l needs OBJ.PROP, OBJ[KEY] or a property of the global object.');

    let variablesReference = 0; /* the global scope */
    if(object !== null) {
      const frame = this.stack[this.currentFrame]?.id ?? 0;
      variablesReference = (await this.session.evaluate(object, frame))?.variablesReference;
      if(!variablesReference) return this.#fail(`${object} is not an object.`);
    }

    const info = await this.#optionalRequest('dataBreakpointInfo', { variablesReference, name });
    if(!info) return this.#fail('This engine has no data watchpoints; use watch without -l.');
    if(info.dataId == null) return this.#fail(`Cannot watch ${expr}: ${info.description}.`);

    const w = { num: this.nextBpNum++, expr, dataId: info.dataId, last: undefined };
    w.last = await this.#watchValue(w);
    this.watches.push(w);
    await this.#sendDataWatches();
    this.print(`Watchpoint ${w.num}: -location ${expr}`);
    return { watchpoint: { num: w.num, expr, value: w.last, location: true } };
  }

  /**
   * return: leave the innermost frame with EXPR (undefined without one). The
   * rest of the function does not run, finally blocks included; the program
   * stops in the caller.
   */
  async cmdReturn(arg) {
    if(!this.#requireStopped()) return;
    if(this.currentFrame != 0) return this.#fail('return only leaves the innermost frame: "frame 0" first.');

    this.onEvent?.('running');
    const stopped = this.session.waitEvent('stopped');
    let body;
    try {
      body = await this.#optionalRequest('forceReturn', arg ? { expression: arg } : {});
    } catch(e) {
      this.onEvent?.('stopped');
      throw e;
    }

    if(!body || body.error) {
      this.onEvent?.('stopped');
      return this.#fail(body ? `${body.error}.` : 'This engine cannot force a return.');
    }

    const ev = await Promise.race([stopped, this.#closed]);
    if(ev?.closed) return this.#outcome(this.#terminated());

    const stop = await this.#nextStop('stepOut', ev);
    return this.#outcome(stop ? await this.#onStopped(stop.ev, stop.watch, true, stop.held) : this.#terminated());
  }

  /** Add or remove a breakpoint, or with `trace` a tracepoint, at file:line (GUI gutter click); any kind there is removed. */
  toggleBreakpoint(file, line, { trace = false } = {}) {
    const i = this.breakpoints.findIndex(b => b.file == file && b.line == line);

    if(i >= 0) {
      const [bp] = this.breakpoints.splice(i, 1);
      this.print(`Deleted ${bp.trace ? 'tracepoint' : 'breakpoint'} ${bp.num}`);
    } else {
      const bp = { num: this.nextBpNum++, file, line, spec: `${file}:${line}`, ...(trace ? { trace: true } : {}) };
      this.breakpoints.push(bp);
      this.print(`${trace ? 'Tracepoint' : 'Breakpoint'} ${bp.num} at ${bp.file}:${bp.line}`);
    }

    this.#sendBreakpoints(file);
  }

  /**
   * Keep breakpoint NUM but do not stop at it (`disabled`), or stop again.
   * Without numbers: all of them. Returns their records.
   */
  setEnabled(nums, enabled) {
    const chosen = nums.length ? this.breakpoints.filter(b => nums.includes(b.num)) : [...this.breakpoints];

    for(const num of nums) if(!chosen.some(b => b.num == num)) this.#fail(`No breakpoint number ${num}.`);

    for(const bp of chosen) {
      if(enabled) delete bp.disabled;
      else bp.disabled = true;
    }
    for(const file of new Set(chosen.map(b => b.file))) this.#sendBreakpoints(file);

    return chosen.map(Debugger.breakpointRecord);
  }

  cmdEnable(arg) {
    return { breakpoints: this.setEnabled(arg ? arg.split(/[\s,]+/).map(Number) : [], true) };
  }

  cmdDisable(arg) {
    return { breakpoints: this.setEnabled(arg ? arg.split(/[\s,]+/).map(Number) : [], false) };
  }

  cmdIgnore(arg) {
    const m = arg.match(/^(\d+)\s+(\d+)$/);
    if(!m) return void this.#fail('Usage: ignore NUM COUNT');

    const bp = this.breakpoints.find(b => b.num == +m[1]);
    if(!bp) return void this.#fail(`No breakpoint number ${m[1]}.`);

    bp.ignore = +m[2];
    this.print(bp.ignore ? `Will ignore next ${bp.ignore} crossings of breakpoint ${bp.num}.` : `Will stop next time breakpoint ${bp.num} is reached.`);

    return { breakpoint: Debugger.breakpointRecord(bp) };
  }

  cmdDelete(arg) {
    let doomed;

    if(!arg) {
      doomed = this.breakpoints;
      this.breakpoints = [];
    } else {
      const nums = arg.split(/[\s,]+/).map(Number);
      doomed = this.breakpoints.filter(b => nums.includes(b.num));
      this.breakpoints = this.breakpoints.filter(b => !nums.includes(b.num));
    }

    for(const file of new Set(doomed.map(b => b.file))) this.#sendBreakpoints(file);

    const nums = arg ? arg.split(/[\s,]+/).map(Number) : null;
    const gone = this.watches.filter(w => !nums || nums.includes(w.num));
    this.watches = this.watches.filter(w => !gone.includes(w));
    if(gone.some(w => w.dataId)) this.#sendDataWatches().catch(() => {});

    return { deleted: [...doomed, ...gone].map(b => b.num) };
  }

  cmdCatch(arg) {
    this.stopOnException = arg != 'off';
    this.session?.stopOnException(this.stopOnException);
    this.print(`Catchpoint on exceptions ${this.stopOnException ? 'enabled' : 'disabled'}.`);
    return { catch: this.stopOnException };
  }

  /* resuming API: each returns the 'stopped' or 'exited' record */
  continue() {
    return this.#resume('continue');
  }

  next() {
    return this.#resume('next');
  }

  step() {
    return this.#resume('stepIn');
  }

  finish() {
    return this.#resume('stepOut');
  }

  async cmdContinue() {
    return this.#outcome(await this.continue());
  }

  async cmdNext() {
    return this.#outcome(await this.next());
  }

  async cmdStep() {
    return this.#outcome(await this.step());
  }

  async cmdFinish() {
    return this.#outcome(await this.finish());
  }

  /**
   * until: run to LOCATION (a temporary breakpoint plus continue); without
   * one, `next` until the line is past the current one or the frame changed,
   * which steps out of loop back-jumps.
   */
  async until(spec) {
    if(!this.session) {
      this.#fail('The program is not being run.');
      return null;
    }

    if(spec) {
      if(!this.tbreak(spec)) return null;
      return this.continue();
    }

    const start = this.stack[0];
    const depth = this.stack.length;
    for(;;) {
      const stop = await this.#nextStop('next');
      if(!stop) return this.#terminated();

      const f = this.stack[0];
      if(/^step/i.test(stop.ev.reason ?? '') && !stop.watch && this.stack.length == depth && f.filename == start.filename && f.line <= start.line) continue;
      return this.#onStopped(stop.ev, stop.watch, true, stop.held);
    }
  }

  /**
   * advance: run to LOCATION, starting the program when it is not running. The
   * breakpoint it needs is removed again however the program stops.
   */
  async cmdAdvance(spec) {
    if(!spec) {
      this.#fail('Argument required (a location).');
      return;
    }

    const bp = this.tbreak(spec);
    if(!bp) return;

    try {
      return await (this.session ? this.cmdContinue() : this.cmdRun(''));
    } finally {
      if(this.breakpoints.some(b => b.num == bp.num)) this.cmdDelete(String(bp.num));
    }
  }

  async cmdUntil(arg) {
    return this.#outcome(await this.until(arg));
  }

  /** the call stack of the last stop, as records */
  backtrace() {
    return this.stack.map(Debugger.frameRecord);
  }

  cmdBacktrace() {
    if(!this.#requireStopped()) return;
    for(const f of this.stack) this.#printFrame(f);
    return { stack: this.backtrace() };
  }

  cmdFrame(arg) {
    if(!this.#requireStopped()) return;

    if(arg) {
      const n = +arg;
      if(!(n >= 0 && n < this.stack.length)) {
        this.#fail('No such frame.');
        return;
      }
      this.currentFrame = n;
    }

    return this.#showFrame();
  }

  #showFrame() {
    const f = this.stack[this.currentFrame];
    this.#printFrame(f);
    this.#printSourceLine(f.filename, f.line);
    const lines = this.#sourceLines(f.filename);
    return { frame: Debugger.frameRecord(f, this.currentFrame), ...(lines?.[f.line - 1] !== undefined ? { source: lines[f.line - 1] } : {}) };
  }

  cmdUp(arg) {
    return this.#shiftFrame(+(arg || 1));
  }

  cmdDown(arg) {
    return this.#shiftFrame(-(arg || 1));
  }

  #shiftFrame(n) {
    if(!this.#requireStopped()) return;

    const dest = this.currentFrame + n;
    if(dest < 0) {
      this.#fail('Bottom (innermost) frame selected; you cannot go down.');
      return;
    }
    if(dest >= this.stack.length) {
      this.#fail('Initial frame selected; you cannot go up.');
      return;
    }

    this.currentFrame = dest;
    return this.#showFrame();
  }

  async #evalExpression(expr) {
    const frame = this.stack[this.currentFrame]?.id ?? 0;
    const body = await this.session.evaluate(expr, frame);
    return body?.result ?? body?.value ?? inspect(body, { colors: false });
  }

  /**
   * eval: evaluate an expression in the selected frame; returns
   * { value, text, type, exception? } where `value` is typed (number,
   * boolean, null, string) and `text` is the engine's string form.
   *
   * ```js
   * (await dbg.eval('a * 2')).value   // 40
   * ```
   *
   * throws Error when the program is not stopped. An expression that throws
   * gives { exception: true } with the error text.
   */
  async eval(expr) {
    if(!this.session || !this.stack.length) throw new Error('The program is not being run.');

    const frame = this.stack[this.currentFrame]?.id ?? 0;
    const body = await this.session.evaluate(expr, frame);
    /* an object without a prototype has no string form */
    const text = `${body?.result ?? body?.value ?? (body?.type == 'object' ? '[object Object]' : inspect(body, { colors: false }))}`;
    const type = body?.type ?? 'undefined';
    let value = text;

    switch (type) {
      case 'integer':
      case 'float':
        value = +text;
        break;
      case 'boolean':
        value = text == 'true';
        break;
      case 'null':
        value = null;
        break;
      case 'undefined':
        value = undefined;
        break;
    }

    /* the engine reports a thrown exception as an ordinary object result */
    const exception = type == 'object' && /^[A-Za-z]*Error\b/.test(text);
    const ref = body?.variablesReference;
    return { value, text, type, ...(ref ? { ref } : {}), ...(exception ? { exception } : {}) };
  }

  /** an eval() result as a command-result payload (`type` is taken by the record) */
  static valueResult(expr, { value, text, type, exception }) {
    return { expr, value, text, valueType: type, ...(exception ? { exception } : {}) };
  }

  /** functions come from the engine as their source text */
  static isFunctionText(text) {
    return /^(async\b|function\b|class\b)|^[^\n[{]*\([^)]*\)\s*(\{|=>)/.test(text);
  }

  static inspectCopy(copy) {
    const out = inspect(copy, { colors: false, depth: 10, compact: -3, breakLength: 80 });

    /* inspect puts each item of a long array on its own line: fill up lines of numbers */
    return out.replace(/^( +)-?[\d.]+,(\n\1-?[\d.]+,?)+$/gm, (run, indent) => indent + run.trim().split(/\s+/).join(' ').replace(/(.{1,72})(?: |$)/g, `$1\n${indent}`).trimEnd());
  }

  /** `name = value` lines of a scope, objects with their members */
  async #printVariables(vars) {
    for(const v of vars) {
      let text = v.value;

      if(v.type == 'object')
        try {
          text = Debugger.inspectCopy(await this.#mirror(v, 0, new Map()));
        } catch(e) {}

      this.print(`${v.name} = ${text}`);
    }
  }

  /** an object's text as print shows it: a copy of its members, through inspect() */
  async #objectText({ text, type, ref, exception }) {
    /* a function on its own is best shown as its source */
    if(type != 'object' || !ref || exception || Debugger.isFunctionText(text)) return text;

    try {
      const copy = await this.#mirror({ value: text, type, variablesReference: ref }, 0, new Map());

      return Debugger.inspectCopy(copy);
    } catch(e) {
      return text;
    }
  }

  /**
   * rebuild a debuggee value from the protocol's variables, so it can be
   * inspected here; `seen` maps references to copies and keeps cycles
   */
  async #mirror({ name, value, type, variablesReference: ref }, depth, seen) {
    const opaque = text => ({ [Symbol.for('quickjs.inspect.custom')]: () => text });
    const functionText = () => opaque(name === undefined ? value : `[Function: ${name}]`);

    if(type == 'string') return value;
    if(type == 'boolean') return value == 'true';
    if(type == 'null') return null;
    if(type == 'undefined') return undefined;
    if(type != 'object') return opaque(value ?? 'Symbol()');

    if(value !== undefined && Debugger.isFunctionText(value)) return functionText();

    if(seen.has(ref)) return seen.get(ref);

    const length = /^Array \((\d+)\)$/.exec(value)?.[1];
    /* no string form at all: Object.create(null), a module namespace */
    const tag = value === undefined ? 'Object' : /^\[object (\w+)\]$/.exec(value)?.[1];

    /* each object costs a request, and display repeats them at every stop */
    if(depth >= 3 || seen.size >= 200) return opaque(length ? `[Array(${length})]` : tag ? `[${tag}]` : value);

    /* a typed array's text is its elements: fetch no more than are shown */
    const typed = !tag && /^-?[\w.]+(,-?[\w.]+)*$/.test(value) ? value.split(',').length : undefined;
    const items = length !== undefined ? +length : typed;

    if(items !== undefined) {
      const array = [];
      seen.set(ref, array);
      const count = Math.min(items, 100);

      if(count)
        for(const item of await this.session.variables(ref, { filter: 'indexed', start: 0, count })) array.push(await this.#mirror(item, depth + 1, seen));

      if(items > count) array.push(opaque(`... ${items - count} more items`));
      return array;
    }

    const members = await this.session.variables(ref);

    const has = key => members.some(m => m.name == key);

    /* functions the pattern misses (x => x, computed method names) */
    if(!tag && has('length') && has('name')) return functionText();

    /* an Error reads better as its message than as message and stack */
    if(/^\w*Error\b/.test(value) && has('stack')) return opaque(value);

    /* a Date, RegExp or Map has nothing of its own to show: keep the engine's text */
    if(tag != 'Object' && members.every(m => m.name == 'lastIndex')) {
      const text = opaque(value);
      seen.set(ref, text);
      return text;
    }

    const object = {};
    seen.set(ref, object);

    for(const member of members.slice(0, 100))
      Object.defineProperty(object, member.name, { value: await this.#mirror(member, depth + 1, seen), enumerable: true, configurable: true });

    if(members.length > 100) object['...'] = opaque(`${members.length - 100} more properties`);
    return object;
  }

  async cmdPrint(arg) {
    if(!arg) {
      this.#fail('Argument required (expression to print).');
      return;
    }
    if(!this.#requireStopped()) return;

    const r = await this.eval(arg);
    const n = ++this.valueCounter;
    this.print(`$${n} = ${await this.#objectText(r)}`);
    return { n, ...Debugger.valueResult(arg, r) };
  }

  async cmdEval(arg) {
    if(!arg) {
      this.#fail('Argument required (expression to evaluate).');
      return;
    }
    if(!this.#requireStopped()) return;

    const r = await this.eval(arg);
    this.print(await this.#objectText(r));
    return Debugger.valueResult(arg, r);
  }

  async cmdCall(arg) {
    if(!arg) {
      this.#fail('The history is empty.');
      return;
    }
    if(!this.#requireStopped()) return;

    const r = await this.eval(arg);
    if(r.type != 'undefined') this.print(`$${++this.valueCounter} = ${await this.#objectText(r)}`);
    return Debugger.valueResult(arg, r);
  }

  cmdEcho(arg) {
    const text = arg.replace(/\\(n|t|\\)/g, (m, c) => ({ n: '\n', t: '\t', '\\': '\\' })[c]);
    this.printRaw(text, 'echo');
    return { text };
  }

  async cmdDisplay(arg) {
    if(!arg) {
      /* bare `display`: print the values of all displays now */
      if(!this.#requireStopped()) return;
      await this.#showDisplays();
      return { displays: await this.#displayValues() };
    }

    const d = { num: this.nextDisplayNum++, expr: arg };
    this.displays.push(d);
    if(this.echoDisplays && this.session && this.stack.length) await this.#showDisplay(d);
    return { display: { num: d.num, expr: d.expr } };
  }

  cmdUndisplay(arg) {
    if(!arg) {
      this.displays = [];
      return {};
    }

    const nums = arg.split(/[\s,]+/).map(Number);
    this.displays = this.displays.filter(d => !nums.includes(d.num));
    return {};
  }

  async #showDisplay(d) {
    let value, text;
    try {
      const r = await this.eval(d.expr);
      value = r.text;
      text = await this.#objectText(r);
    } catch(e) {
      value = text = `<error: ${e.message}>`;
    }
    this.print(`${d.num}: ${d.expr} = ${text}`);
    return value;
  }

  async #showDisplays() {
    for(const d of this.displays) await this.#showDisplay(d);
  }

  /** current value of every auto-display, without printing */
  async #displayValues() {
    const out = [];
    for(const d of this.displays) {
      let value;
      try {
        value = await this.#evalExpression(d.expr);
      } catch(e) {
        value = `<error: ${e.message}>`;
      }
      out.push({ num: d.num, expr: d.expr, value });
    }
    return out;
  }

  cmdList(arg) {
    let file, start;

    if(arg) {
      const loc = this.resolveLocation(arg);
      if(!loc) {
        this.#fail(`Function "${arg}" not defined.`);
        return;
      }
      file = loc.file;
      start = Math.max(1, loc.line - 5);
    } else {
      file = this.listFile ?? this.program;
      start = this.listNext ?? Math.max(1, (this.stack[this.currentFrame]?.line ?? 6) - 5);
    }

    const lines = this.#sourceLines(file);
    if(!lines) {
      this.#fail(file ? `No source file named ${file}.` : 'No default source file.');
      return;
    }

    const shown = [];
    for(let n = start; n < start + 10 && n <= lines.length; n++) {
      this.print(`${n}\t${lines[n - 1]}`);
      shown.push({ n, text: lines[n - 1] });
    }

    this.listFile = file;
    this.listNext = Math.min(start + 10, lines.length + 1);
    return { file, lines: shown };
  }

  async cmdInfo(arg) {
    const what = arg.split(/\s+/)[0] || '';
    const is = word => what && word.startsWith(what);

    if(is('breakpoints') || is('watchpoints')) {
      const breakpoints = this.breakpoints.map(Debugger.breakpointRecord);
      const watchpoints = this.watches.map(w => ({ num: w.num, expr: w.expr }));
      if(!breakpoints.length && !watchpoints.length) {
        this.print('No breakpoints or watchpoints.');
        return { breakpoints, watchpoints };
      }
      this.print('Num     Type           What');
      for(const b of this.breakpoints) this.print(`${String(b.num).padEnd(8)}${b.trace ? 'tracepoint     ' : b.temp ? 'tbreakpoint    ' : 'breakpoint     '}${b.file}:${b.line}${b.spec != `${b.file}:${b.line}` ? ` (${b.spec})` : ''}${b.condition ? ` if ${b.condition}` : ''}${b.trace && b.text != null ? ` -- ${b.text}` : ''}${b.trace || b.hits ? ` (${b.hits ?? 0} hit${b.hits == 1 ? '' : 's'})` : ''}${b.ignore ? ` (ignore next ${b.ignore})` : ''}${b.disabled ? ' (disabled)' : ''}`);
      for(const w of this.watches) this.print(`${String(w.num).padEnd(8)}watchpoint     ${w.expr}`);
      return { breakpoints, watchpoints };
    } else if(is('locals')) {
      if(!this.#requireStopped()) return;
      const frame = this.stack[this.currentFrame]?.id ?? 0;
      const vars = await this.session.variables([frame, 1]);
      if(!vars?.length) this.print('No locals.');
      else await this.#printVariables(vars);
      return { locals: await this.#locals(frame) };
    } else if(is('closure') || is('globals') || is('variables')) {
      if(!this.#requireStopped()) return;
      const closure = is('closure');
      const frame = this.stack[this.currentFrame]?.id ?? 0;
      let vars = (await this.session.variables([frame, closure ? 2 : 0])) ?? [];

      if(!closure && arg.split(/\s+/)[1] != 'all')
        vars = vars.filter(v => !v.name.includes('.') && !Debugger.builtinGlobals.has(v.name) && !v.value?.includes('[native code]'));

      if(!vars.length) this.print(closure ? 'No closure variables.' : 'No globals.');
      else await this.#printVariables(vars);

      return { [closure ? 'closure' : 'globals']: vars.map(({ name, value, type }) => ({ name, value, type })) };
    } else if(is('stack')) {
      return this.cmdBacktrace();
    } else if(is('frame')) {
      return this.cmdFrame('');
    } else if(is('args')) {
      this.print(`Argument list to give program when started is "${this.programArgs.join(' ')}".`);
      return { args: this.programArgs };
    } else if(is('display')) {
      if(!this.displays.length) {
        this.print('There are no auto-display expressions now.');
        return { displays: [] };
      }
      this.print('Num Expression');
      for(const d of this.displays) this.print(`${String(d.num).padEnd(4)}${d.expr}`);
      return { displays: this.displays.map(d => ({ num: d.num, expr: d.expr })) };
    } else if(is('functions')) {
      return this.#infoFunctions(arg.replace(/^\S+\s*/, ''));
    } else if(is('source')) {
      const f = this.stack[this.currentFrame];
      const file = f?.filename ?? this.listFile ?? this.program;
      const lines = this.#sourceLines(file);
      if(!file) {
        this.print('No current source file.');
        return { program: this.program };
      }
      this.print(`Current source file is ${file}`);
      if(lines) this.print(`Contains ${lines.length} line${lines.length == 1 ? '' : 's'}.`);
      this.print(`Program: ${this.program ?? '(none)'}`);
      return { file, line: f?.line ?? null, lines: lines?.length ?? null, program: this.program, sources: this.sourceFiles() };
    } else if(is('sources')) {
      const sources = this.sourceFiles();
      if(!sources.length) this.print('No source files.');
      for(const file of sources) this.print(file);
      return { sources };
    } else if(is('program')) {
      const state = this.session ? (this.stack.length ? 'stopped' : 'running') : 'not running';
      this.print(`Program ${this.program ?? '(none)'}: ${state}${this.child?.pid ? `, process ${this.child.pid}` : ''}.`);
      if(this.exitCode !== null && !this.session) this.print(`It exited with status ${this.exitCode}.`);
      return { program: this.program, state: this.session ? (this.stack.length ? 'stopped' : 'running') : 'exited', pid: this.child?.pid ?? null, exitCode: this.exitCode };
    }

    this.#fail('Usage: info breakpoints|locals|closure|globals [all]|functions [TEXT]|stack|frame|args|display|source|sources|program');
  }

  /* smartcase substring test, as the gui's Ctrl-F: capitals make it case-sensitive */
  static matcher(query) {
    return query == query.toLowerCase() ? text => text.toLowerCase().includes(query) : text => text.includes(query);
  }

  #infoFunctions(query) {
    const matches = Debugger.matcher(query);
    const functions = [];

    for(const file of this.#sourceFiles()) {
      const lines = this.#sourceLines(file);
      if(!lines) continue;

      const found = outline(lines.join('\n')).filter(f => f.kind == 'function' && matches(f.label));

      if(found.length) this.print(`File ${file}:`);
      for(const f of found) this.print(`${f.line}\t${f.label}`);
      functions.push(...found.map(f => ({ name: f.label, file, line: f.line })));
    }

    if(!functions.length) this.print(query ? `No functions match "${query}".` : 'No functions.');
    return { functions };
  }

  cmdSearch(arg) {
    if(!arg) return this.#fail('Argument required (text to search for).');

    const matches = Debugger.matcher(arg);
    const found = [];

    for(const file of this.#sourceFiles()) this.#sourceLines(file)?.forEach((text, i) => matches(text) && found.push({ file, line: i + 1, text }));

    for(const m of found.slice(0, 200)) this.print(`${m.file}:${m.line}\t${m.text.trim()}`);
    if(found.length > 200) this.print(`... ${found.length - 200} more matches`);
    if(!found.length) this.print(`"${arg}" not found.`);

    return { matches: found.slice(0, 200), total: found.length };
  }

  async cmdSet(arg) {
    let m;

    if((m = arg.match(/^args(?:\s+(.*))?$/s))) {
      this.programArgs = m[1] ? splitArgs(m[1]) : [];
      return { args: this.programArgs };
    }

    if((m = arg.match(/^var(?:iable)?\s+(.+)$/s))) {
      if(!this.#requireStopped()) return;
      return Debugger.valueResult(m[1], await this.eval(m[1]));
    }

    /* gdb settings scripts habitually set; nothing here depends on them */
    if(/^(confirm|pagination|width|height|listsize|print|style|verbose|logging)\b/.test(arg)) return { ignored: true };

    this.#fail('Usage: set args ARG... | set var NAME=EXPR');
  }

  cmdInterrupt() {
    if(!this.session) {
      this.#fail('The program is not being run.');
      return;
    }
    this.interrupt();
    return {};
  }

  cmdKill() {
    if(!this.child) {
      this.#fail('The program is not being run.');
      return;
    }

    const { child } = this;
    /* kill first: an engine that sees the connection close runs on */
    child.kill?.();
    this.connection?.close();
    child.wait?.();
    this.#drain(child);
    this.print(child.external ? '[Debuggee detached]' : `[Inferior (process ${child.pid}) killed]`);
    this.child = this.connection = this.session = null;
    this.stack = [];
    this.currentFrame = 0;
    this.lastStop = { type: 'exited', code: null, signal: child.external ? null : 'SIGKILL', killed: true };
    this.report(this.lastStop);
    return { killed: true };
  }

  cmdQuit(arg) {
    const code = arg ? +arg : undefined;
    this.#quit = true;
    if(this.child) this.cmdKill();
    if(this.onQuit) this.onQuit(code);
    else exit(code ?? 0);
    return { code };
  }

  cmdHelp() {
    for(const [name, [, help]] of Object.entries(Debugger.commands)) this.print(help ?? name);
    if(this.definitions.size) this.print(`User-defined: ${[...this.definitions.keys()].join(', ')}`);
    this.print('\nEmpty line repeats the last stepping command. JS directives: prefix with "\\".');
    return { commands: Object.keys(Debugger.commands) };
  }

  /* ---------------- library API ---------------- */

  /**
   * launch: start `program` with the debugger armed and stop at its first
   * statement; returns the 'stopped' record (reason 'entry').
   *
   * ```js
   * const stop = await dbg.launch('script.js', ['a', 'b']);
   * await dbg.launch('script.js', [], { run: true });  // run to the first breakpoint or exit
   * ```
   *
   *   string   program        script to debug
   *   string[] args           its arguments
   *   boolean  options.run    continue past the entry stop
   *
   * returns the 'stopped' record, or 'exited' when the program ended first
   */
  async launch(program, args = [], { run = false } = {}) {
    if(program) this.setProgram(program, args);
    this.external = false;
    if(this.session) this.cmdKill();

    this.lastError = null;
    const record = await this.#start('', run);
    if(this.lastError) throw new Error(this.lastError);
    return record;
  }

  /** the variables of a frame (default: selected) as { name, value, type } records */
  async locals(frame = this.stack[this.currentFrame]?.id ?? 0) {
    if(!this.session) throw new Error('The program is not being run.');
    return this.#locals(frame);
  }

  /** kill the debuggee (if any) and drop the connection */
  close() {
    if(this.child) this.cmdKill();
  }

  /* ---------------- helpers ---------------- */

  #requireStopped() {
    if(!this.session) {
      this.#fail('The program is not being run.');
      return false;
    }
    if(!this.stack.length) {
      this.#fail('No stack.');
      return false;
    }
    return true;
  }

  #printFrame(f) {
    const marker = f.id == this.stack[this.currentFrame]?.id ? '' : ' ';
    this.print(`#${f.id}${marker} ${f.name ?? '??'} () at ${f.filename ?? '??'}:${f.line ?? '?'}`);
  }

  #sourceLines(file) {
    if(!file) return null;
    if(!this.#sourceCache.has(file)) {
      let lines = null;
      try {
        lines = readFileSync(file, 'utf-8').split('\n');
      } catch(e) {}
      this.#sourceCache.set(file, lines);
    }
    return this.#sourceCache.get(file);
  }

  #printSourceLine(file, line) {
    const lines = this.#sourceLines(file);
    if(!lines || !(line >= 1 && line <= lines.length)) return false;
    this.print(`${line}\t${lines[line - 1]}`);
    return true;
  }
}

/* ------------------------------------------------------------------ *
 *  plumbing                                                           *
 * ------------------------------------------------------------------ */

function forwardOutput(fd, write) {
  if(typeof fd != 'number' || fd < 0) return;

  const buf = new ArrayBuffer(4096);
  const decoder = new TextDecoder();

  setReadHandler(fd, () => {
    const r = osRead(fd, buf, 0, buf.byteLength);
    if(r > 0) {
      try {
        write(decoder.decode(new Uint8Array(buf, 0, r)));
      } catch(e) {
        /* fd got reused for something else (e.g. a qjs-lws socket) while this
           handler was still registered; the bytes aren't ours to decode */
        setReadHandler(fd, null);
      }
    } else setReadHandler(fd, null);
  });
}

/* after the child died: flush what is still buffered in its stdio pipes */
function drainOutput(fd, write) {
  if(typeof fd != 'number' || fd < 0) return;

  setReadHandler(fd, null);

  const buf = new ArrayBuffer(4096);
  const decoder = new TextDecoder();

  for(let i = 0; i < 256; i++) {
    let r;
    try {
      r = osRead(fd, buf, 0, buf.byteLength);
    } catch(e) {
      break;
    }
    if(r <= 0) break;
    try {
      write(decoder.decode(new Uint8Array(buf, 0, r)));
    } catch(e) {
      break;
    }
  }
}

function splitArgs(str) {
  const args = [];
  const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
  let m;
  while((m = re.exec(str))) args.push(m[1] ?? m[2] ?? m[3]);
  return args;
}
