/**
 * remote-client.js: the CLI of a debugger that runs in `-m server`.
 *
 * The server owns the program and the command interpreter. RemoteCLI sends it
 * command lines over a WebSocket and prints what comes back, and stands in for
 * a Debugger towards the REPL and the batch loop of qjs-debugger.js.
 */
import { exit } from 'std';
import { TextDecoder, TextEncoder } from 'textcode';
import { FrameDecoder } from './codec.js';
import { Debugger } from './debugger.js';

/* commands about the life of the program, which only the server's terminal has */
const SERVER_ONLY = new Set(['run', 'start', 'starti', 'kill']);

/* "PORT", "HOST:PORT" or a ws:// URL of a debugger server; without a host it is this machine.
   null when `spec` is none of these */
export function ServerURL(spec = '8998') {
  if(/^wss?:\/\//.test(spec)) return spec;

  const m = /^(?:([^:/\s]*):)?(\d+)$/.exec(spec);
  return m ? `ws://${m[1] || '127.0.0.1'}:${m[2]}/` : null;
}

export class RemoteCLI {
  /* what the REPL and the batch loop read from a Debugger */
  busy = false;
  session = null;
  child = null;
  lastRepeat = null;
  lastError = null;
  exitCode = null;
  onQuit = null;
  print = () => {};
  printRaw = () => {};

  program = null;
  stack = [];

  #url;
  #ws = null;
  #seq = 0;
  #pending = new Map(); /* seq -> { done, failed } */
  #interrupted = false;
  #local = new Debugger({}); /* never runs a program: only completes what is typed */

  constructor(url) {
    this.#url = url;
  }

  /** connect: resolves once the server's state is in; rejects when there is no server */
  async connect() {
    const WebSocket = globalThis.WebSocket ?? (await import('websocket')).WebSocket;
    const decoder = new FrameDecoder({
      decodeText: bytes => new TextDecoder().decode(bytes),
      onFrame: json => this.#dispatch(JSON.parse(json)),
    });
    const encoder = new TextEncoder();

    await new Promise((open, failed) => {
      /* 'browser': the answers come length-framed, so large ones survive being split */
      const ws = (this.#ws = new WebSocket(this.#url, 'browser'));
      ws.binaryType = 'arraybuffer';
      ws.onopen = open;
      ws.onmessage = e => {
        /* binary: the program's captured output, the first byte is the channel */
        if(typeof e.data != 'string') this.printRaw(new TextDecoder().decode(new Uint8Array(e.data, 1)));
        else decoder.push(encoder.encode(e.data));
      };
      ws.onerror = ws.onclose = () => {
        failed(new Error(`no debugger server at ${this.#url}`));
        this.#lost();
      };
    });

    await this.#call({ type: 'command', line: '' }); /* an empty line asks for the state */
  }

  /** one line telling where the program is */
  status() {
    const [top] = this.stack;
    const where = !this.session ? 'the program is not running' : this.busy ? 'the program is running' : top ? `stopped at ${top.filename}:${top.line}` : 'stopped';
    return `${this.program}: ${where}`;
  }

  async execute(line) {
    const [, word = '', arg = ''] = /^\s*(\S*)\s*(.*)$/s.exec(line);
    const command = Debugger.aliases[word] ?? word;

    this.lastError = null;

    if(command == 'quit') {
      /* only this client goes: the server and the program stay */
      const code = arg ? +arg : undefined;
      if(this.onQuit) this.onQuit(code);
      else exit(code ?? 0);
      return;
    }

    if(SERVER_ONLY.has(command)) {
      this.lastError = `The server runs the program: "${command}" is not available here, use "continue".`;
      this.print(this.lastError);
      return;
    }

    this.lastError = await this.#call({ type: 'command', line });
  }

  /* an idle program pauses only once it runs on: a second ^C must still get the prompt back */
  interrupt() {
    if(this.#interrupted) {
      this.print('[Left the server; the program runs on]');
      exit(0);
    }

    this.#interrupted = true;
    this.print('Pausing when the program runs on; ^C again leaves the client.');
    this.#call({ type: 'command', line: 'interrupt' }).catch(() => {});
  }

  getCompletions(line, cursor) {
    return this.#local.getCompletions(line, cursor);
  }

  close() {
    this.#ws.onclose = this.#ws.onerror = null;
    this.#ws.close();
  }

  cmdKill() {}

  /** send `msg` with a new seq; resolves with the error of its 'done', or null */
  #call(msg) {
    const seq = ++this.#seq;

    return new Promise((done, failed) => {
      this.#pending.set(seq, { done, failed });
      this.#ws.send(JSON.stringify({ ...msg, seq }));
    });
  }

  #dispatch(msg) {
    if(msg.type == 'console') this.print(msg.text);
    else if(msg.type == 'error') this.print(`server: ${msg.message}`);
    else if(msg.type == 'done') {
      this.#pending.get(msg.seq)?.done(msg.error ?? null);
      this.#pending.delete(msg.seq);
    } else if(msg.event?.type == 'breakpoints') this.#apply(msg.event);
    else if(msg.event?.type == 'terminated') this.#apply({ state: 'exited' });
  }

  /* the server's published model; its events from the engine are not judged yet */
  #apply({ state, program, stack, lastRepeat }) {
    this.busy = state == 'running';
    if(!this.busy) this.#interrupted = false;
    this.session = state == 'exited' ? null : {};
    this.program = program ?? this.program;
    this.stack = state == 'stopped' ? (stack ?? []) : [];
    this.lastRepeat = lastRepeat ?? this.lastRepeat;
  }

  #lost() {
    if(!this.#pending.size && !this.session) return;

    this.busy = false;
    this.session = null;
    this.print('[Lost the connection to the server]');
    for(const { failed } of this.#pending.values()) failed(new Error('connection closed'));
    this.#pending.clear();
  }
}
