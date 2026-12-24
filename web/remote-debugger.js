/**
 * web/remote-debugger.js: the part of debugger.js's Debugger that gui/ uses,
 * mirrored over the server's WebSocket.
 *
 * The server owns the model: it publishes its state (a 'breakpoints' event)
 * and everything that changes it goes there as a command line. Only
 * `evaluate` and `variables` are engine requests of their own.
 */

import { host } from '/shim/host.js';
import { resolve } from 'path';

/* every message from the server is "%08x\n<json>\n", the number counting bytes */
class Frames {
  #buffer = new Uint8Array(0);
  #decoder = new TextDecoder();

  push(bytes, onMessage) {
    const joined = new Uint8Array(this.#buffer.length + bytes.length);
    joined.set(this.#buffer);
    joined.set(bytes, this.#buffer.length);
    this.#buffer = joined;

    while(this.#buffer.length >= 9) {
      const length = parseInt(this.#decoder.decode(this.#buffer.subarray(0, 8)), 16);
      if(this.#buffer.length < 9 + length) return;

      const json = this.#decoder.decode(this.#buffer.subarray(9, 9 + length));
      this.#buffer = this.#buffer.slice(9 + length);
      onMessage(JSON.parse(json));
    }
  }
}

export class RemoteDebugger {
  program = null;
  cwd = '/';
  child = null;
  session = null;
  busy = false;
  external = false;
  connected = false;
  stack = [];
  breakpoints = [];
  displays = [];
  sources = [];
  lastStop = null;
  lastRepeat = null;
  nextBpNum = 0;
  stopOnException = false;

  /* set by the GUI */
  print = text => this.#backlog.push(text);
  printRaw = () => {};
  onEvent = null;

  #url;
  #ws = null;
  #app = null;
  #backlog = [];
  #seq = 0;
  #pending = new Map(); /* seq -> resolve */
  #frame = 0;
  #serverFrame = 0;
  #stopSeq = 0;
  #state = 'exited';
  #session = {
    evaluate: (expression, frameId = 0) => this.#request('evaluate', { expression, frameId }),
    variables: ref => this.#request('variables', { variablesReference: Array.isArray(ref) ? (ref[0] << 2) + ref[1] : ref }),
  };

  constructor(url) {
    this.#url = url;
  }

  /** resolves once the first state is in; rejects when there is no server */
  connect() {
    return new Promise((ready, failed) => {
      const frames = new Frames(),
        encoder = new TextEncoder();
      const ws = (this.#ws = new WebSocket(this.#url, 'browser'));
      ws.binaryType = 'arraybuffer';

      ws.onopen = () => {
        this.connected = true;
        this.#send({ type: 'command', line: '' }); /* asks for the state */
      };
      ws.onmessage = e => {
        /* text: protocol frames; binary: the debuggee's output, first byte the channel */
        if(typeof e.data != 'string') return this.printRaw(new TextDecoder().decode(new Uint8Array(e.data, 1)));

        frames.push(encoder.encode(e.data), msg => {
          this.#dispatch(msg);
          if(msg.event?.type == 'breakpoints') ready();
        });
      };
      ws.onclose = () => {
        this.connected = false;
        this.#gone('[Lost the connection to the server]');
        failed(new Error(`no debugger server at ${this.#url}`));
      };
    });
  }

  /** the GUI is up: hand it what was printed before */
  attach(app) {
    this.#app = app;
    for(const text of this.#backlog.splice(0)) this.print(text);
    app.tree.setImports(this.sourceFiles());
    if(this.stack.length) this.onEvent?.('stopped');
  }

  #send(msg) {
    if(this.#ws?.readyState == WebSocket.OPEN) this.#ws.send(JSON.stringify(msg));
  }

  /** send `msg` with a new seq; resolves with the body of its answer */
  #call(msg) {
    const seq = ++this.#seq;

    return new Promise((done, failed) => {
      if(!this.connected) return failed(new Error('not connected'));
      this.#pending.set(seq, { done, failed });
      this.#send(msg(seq));
    });
  }

  #request(command, args) {
    return this.#call(request_seq => ({ type: 'request', request: { request_seq, command, args } }));
  }

  #answer(seq, body, error) {
    const pending = this.#pending.get(seq);
    this.#pending.delete(seq);
    error ? pending?.failed(new Error(error)) : pending?.done(body);
  }

  #gone(why) {
    for(const seq of [...this.#pending.keys()]) this.#answer(seq, null, 'connection closed');
    this.print(why);
    this.#apply({ state: 'exited' });
  }

  #dispatch(msg) {
    if(msg.type == 'console') this.print(msg.text);
    else if(msg.type == 'done') this.#answer(msg.seq, msg.body);
    else if(msg.type == 'response') this.#answer(msg.request_seq, msg.body, msg.success === false ? (msg.error ?? msg.message ?? 'request failed') : null);
    else if(msg.type == 'error') this.print(`server: ${msg.message}`);
    /* the engine's own stop events arrive before the server has judged conditions
       and tracepoints: only its state counts */
    else if(msg.event?.type == 'breakpoints') this.#apply(msg.event);
    else if(msg.event?.type == 'terminated') this.#apply({ state: 'exited' });
  }

  #apply(s) {
    const state = s.state ?? this.#state;
    const changed = state != this.#state || (s.stopSeq ?? this.#stopSeq) != this.#stopSeq;
    const displays = JSON.stringify(this.displays);

    if(s.cwd) this.cwd = host.cwd = s.cwd;
    if(s.gitignore !== undefined) host.gitignore = s.gitignore;
    this.program = s.program ?? this.program;
    this.sources = s.sources ?? this.sources;
    if(s.lastRepeat !== undefined) this.lastRepeat = s.lastRepeat;
    this.breakpoints = s.breakpoints ?? this.breakpoints;
    this.stopOnException = s.stopOnException ?? this.stopOnException;
    this.displays = s.displays ?? this.displays;
    if(state == 'exited' && (s.exited || this.#state != 'exited')) this.lastStop = { type: 'exited' };
    else if(state != 'exited') this.lastStop = s.reason ? { reason: s.reason } : null;

    this.#state = state;
    this.#stopSeq = s.stopSeq ?? this.#stopSeq;
    this.child = state == 'exited' ? null : { external: true };
    this.session = state == 'exited' ? null : this.#session;
    this.busy = state == 'running';
    this.stack = state == 'stopped' ? (s.stack ?? this.stack) : [];
    this.#serverFrame = s.currentFrame ?? 0;
    if(changed) this.#frame = this.#serverFrame;

    if(changed) this.onEvent?.(state);
    else if(this.#app) {
      this.#app.tree.setImports(this.sourceFiles());
      if(JSON.stringify(this.displays) != displays) this.#app.refreshDisplays();
    }
  }

  get currentFrame() {
    return this.#frame;
  }

  /* console commands run on the server, in the frame selected there */
  set currentFrame(i) {
    this.#frame = i;
    if(i != this.#serverFrame) this.execute(`frame ${(this.#serverFrame = i)}`);
  }

  /* the server debugs the process it started: it cannot be started or killed from here */
  get unsupported() {
    return new Set(this.child ? ['run', 'start', 'kill'] : ['run', 'start', 'kill', 'continue', 'next', 'step', 'finish', 'pause']);
  }

  sourceFiles() {
    return this.sources;
  }

  /** the name the engine knows a file by: the entry script as given, the rest absolute */
  engineName(file) {
    if(file == this.program || this.stack.some(f => f.filename == file)) return file;

    const path = resolve(file);
    return this.program && path == resolve(this.program) ? this.program : path;
  }

  execute(line) {
    return this.#call(seq => ({ type: 'command', line, seq }));
  }

  getCompletions(line, cursor) {
    return this.#call(seq => ({ type: 'complete', line, cursor, seq })).catch(() => null);
  }

  interrupt() {
    this.execute('interrupt').catch(() => {});
  }

  toggleBreakpoint(file, line, { trace = false } = {}) {
    const bp = this.breakpoints.find(b => b.file == file && b.line == line);
    this.execute(bp ? `delete ${bp.num}` : `${trace ? 'trace' : 'break'} ${file}:${line}`).catch(err => this.print(`${err.message}`));
  }

  cmdDisplay(expr) {
    return this.execute(`display ${expr}`);
  }

  cmdUndisplay(num) {
    return this.execute(`undisplay ${num}`).catch(() => {});
  }

  cmdKill() {}
}
