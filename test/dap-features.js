/* dap-features.js: DAP conditional / hit-count / function breakpoints and exception filters.
 *
 * ```sh
 * qjsm test/dap-features.js [interpreter]   # needs an engine with patches 011 and 012
 * ```
 *
 * Each case launches test/cases/features.js, sets one kind of breakpoint, and
 * lists the `i` seen at every stop.
 */
import { spawn } from 'child_process';
import { dirname, join } from 'path';
import { read as osRead, setReadHandler, write as osWrite, setTimeout as osSetTimeout } from 'os';
import { exit } from 'std';
import { TextDecoder, TextEncoder } from 'textcode';
import process from 'process';

const here = dirname(process.argv[1]);
const interpreter = process.argv[2] ?? 'qjsm';
const adapter = join(here, '..', 'qjs-debugger.js');
const program = join(here, 'cases', 'features.js');

let child;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let seq = 0;
let buffer = new Uint8Array(0);
const pending = new Map(); /* request_seq -> resolve */
const events = []; /* received events not yet consumed */
const eventWaiters = [];

function dispatch(msg) {
  if(msg.type == 'response') pending.get(msg.request_seq)?.(msg);
  else if(msg.type == 'event') {
    const i = eventWaiters.findIndex(w => w.name == msg.event);
    if(i >= 0) eventWaiters.splice(i, 1)[0].resolve(msg);
    else events.push(msg);
  }
}

function feed(chunk) {
  const joined = new Uint8Array(buffer.length + chunk.length);
  joined.set(buffer, 0);
  joined.set(chunk, buffer.length);
  buffer = joined;

  for(;;) {
    const text = decoder.decode(buffer);
    const sep = text.indexOf('\r\n\r\n');
    if(sep < 0) return;
    const length = +text.slice(0, sep).match(/Content-Length:\s*(\d+)/i)[1];
    const start = encoder.encode(text.slice(0, sep + 4)).length;
    if(buffer.length < start + length) return;
    dispatch(JSON.parse(decoder.decode(buffer.subarray(start, start + length))));
    buffer = buffer.slice(start + length);
  }
}

const rbuf = new ArrayBuffer(65536);
/* a fresh adapter process (and client state) per case: one launch each */
function start() {
  buffer = new Uint8Array(0);
  pending.clear();
  events.length = 0;
  eventWaiters.length = 0;
  const c = (child = spawn('qjsm', [adapter, '-m', 'dap', '-i', interpreter], { stdio: ['pipe', 'pipe', 'inherit'] }));
  setReadHandler(c.stdout, () => {
    const r = osRead(c.stdout, rbuf, 0, rbuf.byteLength);
    if(r > 0) feed(new Uint8Array(rbuf, 0, r));
    else setReadHandler(c.stdout, null);
  });
}

function waitAny(...names) {
  return Promise.race(names.map(waitEvent)).then(e => {
    for(const n of names) {
      const i = eventWaiters.findIndex(w => w.name == n);
      if(i >= 0) eventWaiters.splice(i, 1);
    }
    return e;
  });
}

function request(command, args = {}) {
  const request_seq = ++seq;
  const json = JSON.stringify({ seq: request_seq, type: 'request', command, arguments: args });
  const bytes = encoder.encode(`Content-Length: ${encoder.encode(json).length}\r\n\r\n${json}`);
  osWrite(child.stdin, bytes.buffer, 0, bytes.length);
  return new Promise(resolve => pending.set(request_seq, resolve));
}

function waitEvent(name) {
  const i = events.findIndex(e => e.event == name);
  if(i >= 0) return Promise.resolve(events.splice(i, 1)[0]);
  return new Promise(resolve => eventWaiters.push({ name, resolve }));
}

let failures = 0;
function check(what, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ' ' + detail}`);
  if(!ok) failures++;
}

osSetTimeout(() => {
  console.log('FAIL timeout');
  child.kill();
  exit(1);
}, 100000);


/* run one launch: configure(), then continue through every stop, collecting `i` and the reason */
async function run(configure) {
  start();
  const init = await request('initialize', { adapterID: 'qjs', linesStartAt1: true, columnsStartAt1: true });
  await request('launch', { program, interpreter, stopOnEntry: false });
  await waitEvent('initialized');
  await configure(init);
  await request('configurationDone');
  const out = [];
  for(;;) {
    const e = await waitAny('stopped', 'terminated');
    if(e.event == 'terminated') break;
    const st = await request('stackTrace', { threadId: e.body.threadId });
    const top = st.body.stackFrames[0];
    const v = await request('evaluate', { expression: 'typeof i == "number" ? i : -1', frameId: top.id, context: 'repl' });
    const rec = { reason: e.body.reason, line: top.line, i: v.body?.result };
    if(e.body.reason == 'exception') rec.info = (await request('exceptionInfo', { threadId: e.body.threadId })).body;
    out.push(rec);
    await request('continue', { threadId: e.body.threadId });
  }
  await request('disconnect');
  child.kill();
  return out;
}
const iList = r => r.map(s => s.i).join(',');
const setBps = (breakpoints) => () => request('setBreakpoints', { source: { path: program }, breakpoints });

let r = await run(async init => {
  const c = init.body;
  check('capabilities', c.supportsConditionalBreakpoints && c.supportsHitConditionalBreakpoints && c.supportsFunctionBreakpoints && c.supportsExceptionInfoRequest && c.supportsExceptionOptionsRequest && c.exceptionBreakpointFilters.length == 2, JSON.stringify(c));
  await setBps([{ line: 3, condition: 'i == 3' }])();
});
check('condition i == 3', iList(r) == '3', iList(r));

r = await run(setBps([{ line: 3, hitCondition: '2' }]));
check('hitCondition 2', iList(r) == '1', iList(r)); /* N: the Nth hit only */

r = await run(setBps([{ line: 3, hitCondition: '%2' }]));
check('hitCondition %2', iList(r) == '1,3,5', iList(r));

r = await run(setBps([{ line: 3, hitCondition: '>3' }]));
check('hitCondition >3', iList(r) == '3,4,5', iList(r));

r = await run(setBps([{ line: 3, condition: 'i > 1', hitCondition: '==2' }]));
check('condition + hitCondition', iList(r) == '3', iList(r));

r = await run(async () => {
  const fb = await request('setFunctionBreakpoints', { breakpoints: [{ name: 'h' }] });
  check('setFunctionBreakpoints verified', fb.success && fb.body.breakpoints.length == 1 && fb.body.breakpoints[0].verified, JSON.stringify(fb));
});
check('function breakpoint h', r.length == 1 && r[0].reason == 'function breakpoint' && r[0].line == 6, JSON.stringify(r));

r = await run(async () => {
  await request('setFunctionBreakpoints', { breakpoints: [{ name: 'f', hitCondition: '>=5' }] });
});
check('function breakpoint hitCondition', r.length == 2 && r[0].i == '4', JSON.stringify(r));

r = await run(() => request('setExceptionBreakpoints', { filters: ['exceptions'] }));
check('all exceptions', r.length == 2 && r.every(s => s.reason == 'exception'), JSON.stringify(r));

r = await run(() => request('setExceptionBreakpoints', { filters: ['uncaught'] }));
check('uncaught exceptions only', r.length == 1 && r[0].info?.details?.message == 'boom', JSON.stringify(r));

r = await run(() => request('setExceptionBreakpoints', { filters: [], exceptionOptions: [{ path: [{ names: ['Caught'] }], breakMode: 'unhandled' }] }));
check('exceptionOptions unhandled', r.length == 1 && r[0].info?.breakMode == 'unhandled', JSON.stringify(r));

r = await run(() => request('setExceptionBreakpoints', { filters: [], exceptionOptions: [{ path: [], breakMode: 'always' }] }));
check('exceptionOptions always', r.length == 2, JSON.stringify(r));

r = await run(() => request('setExceptionBreakpoints', { filters: [], exceptionOptions: [{ path: [], breakMode: 'never' }] }));
check('exceptionOptions never', r.length == 0, JSON.stringify(r));

const ex = (await run(() => request('setExceptionBreakpoints', { filters: ['exceptions'] })))[0].info;
check('exceptionInfo body', ex?.exceptionId && ex.description && ex.breakMode == 'always' && ex.details?.message == 'caught' && ex.details?.typeName, JSON.stringify(ex));

exit(failures ? 1 : 0);
