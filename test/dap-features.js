/* dap-features.js: DAP conditional / hit-count / function breakpoints and exception filters.
 *
 * ```sh
 * qjsm test/dap-features.js [interpreter]   # needs an engine with patches 011 and 012
 * ```
 *
 * Needs an engine with patches 011-014 and the group 4 commit (disassemble, memory, data and instruction breakpoints) plus 016 (step by instruction). Each case launches test/cases/features.js, sets one kind of breakpoint, and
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

const outputs = []; /* every DAP 'output' event body */
function dispatch(msg) {
  if(msg.type == 'event' && msg.event == 'output') outputs.push(msg.body);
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
}, 130000);


/* run one launch: configure(), then continue through every stop, collecting `i` and the reason */
let target = program;
async function run(configure, onStop) {
  start();
  const init = await request('initialize', { adapterID: 'qjs', linesStartAt1: true, columnsStartAt1: true });
  await request('launch', { program: target, interpreter, stopOnEntry: false });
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
    if(onStop) rec.extra = await onStop(top, e);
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

/* group 2: variables, sources, modules, output */
target = join(here, 'cases', 'vars.js');
r = await run(
  () => request('setFunctionBreakpoints', { breakpoints: [{ name: 'work' }, { name: 'ev' }] }),
  async (top, e) => {
    const x = {};
    if(top.name == 'work') {
      const scopes = (await request('scopes', { frameId: top.id })).body.scopes;
      const ref = scopes[0].variablesReference;
      const sv = await request('setVariable', { variablesReference: ref, name: 'local', value: '40 + 2', frameId: top.id });
      x.setVariable = sv.body;
      x.after = (await request('evaluate', { expression: 'local', frameId: top.id, context: 'repl' })).body?.result;
      x.bad = await request('setVariable', { variablesReference: ref, name: 'local', value: 'nope.x', frameId: top.id });
      x.setExpression = (await request('setExpression', { frameId: top.id, expression: 'counter', value: '100' })).body;
      const o = (await request('evaluate', { expression: 'obj', frameId: top.id, context: 'repl' })).body;
      x.prop = (await request('setVariable', { variablesReference: o.variablesReference, name: 'a', value: '7' })).body;
      x.modules = await request('modules', {});
      x.modulesPaged = await request('modules', { startModule: 1, moduleCount: 1 });
      x.loaded = await request('loadedSources', {});
      x.source = await request('source', { source: { path: target } });
      x.frames = (await request('stackTrace', { threadId: e.body.threadId })).body.stackFrames;
    } else {
      x.frames = (await request('stackTrace', { threadId: e.body.threadId })).body.stackFrames;
      x.ref = x.frames[0].source?.sourceReference;
      x.byRef = await request('source', { sourceReference: x.ref });
      x.byRefSource = await request('source', { source: { sourceReference: x.ref } });
    }
    return x;
  },
);
const w = r.find(s => s.extra?.setVariable)?.extra;
check('setVariable local', w?.setVariable?.value == '42' && w.after == '42', JSON.stringify(w?.setVariable) + w?.after);
check('setVariable error is an error response', w?.bad?.success === false && /not defined/.test(w.bad.message ?? ''), JSON.stringify(w?.bad));
check('setExpression', w?.setExpression?.value == '100', JSON.stringify(w?.setExpression));
check('setVariable object property', w?.prop?.value == '7', JSON.stringify(w?.prop));
const mods = w?.modules?.body;
check('modules', mods?.totalModules >= 2 && mods.modules.some(m => m.name == 'std' && m.isUserCode === false) && mods.modules.some(m => m.path == target && m.isUserCode), JSON.stringify(mods).slice(0, 300));
check('modules paging', w?.modulesPaged?.body?.modules?.length == 1 && w.modulesPaged.body.totalModules == mods?.totalModules, JSON.stringify(w?.modulesPaged?.body));
check('loadedSources', w?.loaded?.body?.sources?.some(x => x.path == target), JSON.stringify(w?.loaded?.body));
check('source by path', /let counter = 5;/.test(w?.source?.body?.content ?? ''), JSON.stringify(w?.source?.body)?.slice(0, 100));
const ev = r.find(s => s.extra?.ref !== undefined)?.extra;
check('frame of eval code has a sourceReference', ev?.ref > 0 && ev.frames[0].source.name, JSON.stringify(ev?.frames?.[0]));
check('source by sourceReference', /return v \+ 1;/.test(ev?.byRef?.body?.content ?? '') && ev.byRefSource?.body?.content == ev.byRef.body.content, JSON.stringify(ev?.byRef));
check('output events', outputs.some(o => o.category == 'stdout' && /to stdout/.test(o.output)) && outputs.some(o => o.category == 'stderr' && /to stderr/.test(o.output)), JSON.stringify(outputs.slice(0, 6)));

/* group 3: threads, stepInTargets, breakpointLocations, restart */
target = join(here, 'cases', 'targets.js');
r = await run(
  async () => {
    const bl = await request('breakpointLocations', { source: { path: target }, line: 1, endLine: 11 });
    check('breakpointLocations answers lines', bl.success && bl.body.breakpoints.length > 0 && bl.body.breakpoints.every(b => b.line >= 1), JSON.stringify(bl));
    await request('setBreakpoints', { source: { path: target }, breakpoints: [{ line: 8 }] });
  },
  async (top, e) => {
    const x = {};
    const th = await request('threads');
    x.threads = th.body?.threads;
    x.otherStack = await request('stackTrace', { threadId: (x.threads?.[0]?.id ?? 1) + 100 });
    x.otherEval = await request('evaluate', { expression: '1', frameId: top.id, threadId: 999 });
    const t = await request('stepInTargets', { frameId: top.id });
    x.targets = t.body?.targets;
    if(x.targets?.length == 2) {
      await request('stepIn', { threadId: e.body.threadId, targetId: x.targets[1].id });
      const stop = await waitEvent('stopped');
      x.stepReason = stop.body.reason;
      x.stack = (await request('stackTrace', { threadId: stop.body.threadId })).body.stackFrames.slice(0, 2).map(f => `${f.name}:${f.line}`);
    }
    return x;
  },
);
const tg = r[0]?.extra;
check('threads from the engine', tg?.threads?.length >= 1 && tg.threads[0].id > 0 && tg.threads[0].name, JSON.stringify(tg?.threads));
check('other threads have no frames', tg?.otherStack?.body?.stackFrames?.length == 0 && tg.otherEval.success === false, JSON.stringify([tg?.otherStack, tg?.otherEval]).slice(0, 300));
check('stepInTargets: two calls on the line', tg?.targets?.length == 2 && tg.targets.every(t => t.label), JSON.stringify(tg?.targets));
check('stepIn with targetId enters the second callee', tg?.stepReason == 'stepIn' && /^g:/.test(tg.stack?.[0] ?? ''), JSON.stringify([tg?.stepReason, tg?.stack]));

/* restart: relaunch the same configuration, the breakpoints come back */
{
  start();
  await request('initialize', { adapterID: 'qjs', linesStartAt1: true, columnsStartAt1: true });
  await request('launch', { program: target, interpreter, stopOnEntry: false });
  await waitEvent('initialized');
  await request('setBreakpoints', { source: { path: target }, breakpoints: [{ line: 8 }] });
  await request('configurationDone');
  const first = await waitEvent('stopped');
  const rs = await request('restart', {});
  const second = await waitAny('stopped', 'terminated');
  check('restart relaunches and the breakpoint fires again', rs.success && first.body.reason == 'breakpoint' && second.event == 'stopped' && second.body.reason == 'breakpoint', JSON.stringify([rs, second]).slice(0, 300));
  await request('disconnect');
  child.kill();
}

/* group 4: disassemble, instruction breakpoints, memory, data breakpoints */
{
  const lowlevel = join(here, 'cases', 'lowlevel.js');
  start();
  const init = await request('initialize', { adapterID: 'qjs', linesStartAt1: true, columnsStartAt1: true });
  const c = init.body;
  check('group 4 capabilities', c.supportsDisassembleRequest && c.supportsInstructionBreakpoints && c.supportsReadMemoryRequest && c.supportsWriteMemoryRequest && c.supportsDataBreakpoints, JSON.stringify(c));
  await request('launch', { program: lowlevel, interpreter, stopOnEntry: false });
  await waitEvent('initialized');
  await request('setBreakpoints', { source: { path: lowlevel }, breakpoints: [{ line: 10 }] });
  await request('configurationDone');
  const first = await waitEvent('stopped');
  const tid = first.body.threadId;
  const frame = (await request('stackTrace', { threadId: tid })).body.stackFrames[0];
  check('stack frame has an instructionPointerReference', typeof frame.instructionPointerReference == 'string', JSON.stringify(frame));

  const dis = await request('disassemble', { memoryReference: frame.instructionPointerReference, instructionOffset: 0, instructionCount: 5 });
  const ins = dis.body?.instructions;
  check('disassemble window', dis.success && ins.length == 5 && ins.every(i => i.address && i.instruction && i.instructionBytes), JSON.stringify(dis).slice(0, 300));
  const padded = (await request('disassemble', { memoryReference: frame.instructionPointerReference, instructionOffset: -3, instructionCount: 5 })).body?.instructions;
  check('disassemble pads before the start', padded?.length == 5 && padded[0].presentationHint == 'invalid' && padded[3].presentationHint != 'invalid', JSON.stringify(padded?.map(i => i.address)));

  /* memory of buf, through the global scope */
  const scopes = (await request('scopes', { frameId: frame.id })).body.scopes;
  const globalScope = scopes.find(s => /global/i.test(s.name));
  const globals = (await request('variables', { variablesReference: globalScope.variablesReference })).body.variables;
  const buf = globals.find(v => v.name == 'buf');
  const cfg = globals.find(v => v.name == 'cfg');
  check('typed array variable has a memoryReference', typeof buf?.memoryReference == 'string', JSON.stringify(buf));
  const hex = b64 => [...atob(b64)].map(ch => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  const rm = await request('readMemory', { memoryReference: buf.memoryReference, offset: 0, count: 4 });
  check('readMemory', rm.success && hex(rm.body.data) == '01020304', JSON.stringify(rm));
  const wm = await request('writeMemory', { memoryReference: buf.memoryReference, offset: 2, data: btoa('\x07\x08') });
  const rm2 = await request('readMemory', { memoryReference: buf.memoryReference, offset: 0, count: 4 });
  check('writeMemory', wm.success && wm.body.bytesWritten == 2 && hex(rm2.body.data) == '01020708', JSON.stringify([wm, rm2]));
  const oob = await request('writeMemory', { memoryReference: buf.memoryReference, offset: 3, data: btoa('\x07\x08') });
  check('writeMemory out of bounds is an error', oob.success === false, JSON.stringify(oob));

  /* data breakpoint on cfg.count: stops after the write, the next line */
  const info = await request('dataBreakpointInfo', { variablesReference: cfg.variablesReference, name: 'count' });
  check('dataBreakpointInfo', info.success && typeof info.body.dataId == 'string' && info.body.accessTypes?.includes('write'), JSON.stringify(info));
  const bad = await request('dataBreakpointInfo', { variablesReference: 0, name: 't' });
  check('dataBreakpointInfo refuses a non-property', bad.body?.dataId === null && bad.body.description, JSON.stringify(bad));
  const sd = await request('setDataBreakpoints', { breakpoints: [{ dataId: info.body.dataId }] });
  check('setDataBreakpoints', sd.success && sd.body.breakpoints[0].verified, JSON.stringify(sd));
  await request('continue', { threadId: tid });
  const dstop = await waitEvent('stopped');
  const dv = await request('evaluate', { expression: 'cfg.count', frameId: 0, context: 'repl' });
  check('data breakpoint stop', dstop.body.reason == 'data breakpoint' && dv.body?.result == '5', JSON.stringify([dstop.body, dv.body]));
  await request('setDataBreakpoints', { breakpoints: [] });

  /* instruction breakpoint on the 'add' of `t += i` in f */
  await request('setBreakpoints', { source: { path: lowlevel }, breakpoints: [] });
  await request('setFunctionBreakpoints', { breakpoints: [{ name: 'f' }] });
  await request('continue', { threadId: tid });
  const fstop = await waitEvent('stopped');
  await request('setFunctionBreakpoints', { breakpoints: [] });
  const ffr = (await request('stackTrace', { threadId: tid })).body.stackFrames[0];
  const fdis = (await request('disassemble', { memoryReference: ffr.instructionPointerReference })).body?.instructions ?? [];
  const add = fdis.find(i => /^add/.test(i.instruction));
  const sib = await request('setInstructionBreakpoints', { breakpoints: [{ instructionReference: add?.address }] });
  check('setInstructionBreakpoints', fstop.body.reason == 'function breakpoint' && sib.success && sib.body.breakpoints[0].verified, JSON.stringify([fstop.body, sib]).slice(0, 300));
  await request('continue', { threadId: tid });
  const istop = await waitEvent('stopped');
  const itop = (await request('stackTrace', { threadId: tid })).body.stackFrames[0];
  check('instruction breakpoint stop', istop.body.reason == 'instruction breakpoint' && itop.name == 'f', JSON.stringify([istop.body, itop.name]));
  await request('disconnect');
  child.kill();

  /* stepping by instruction, from the two calls of f in main */
  start();
  const caps = (await request('initialize', { adapterID: 'qjs', linesStartAt1: true, columnsStartAt1: true })).body;
  check('stepping granularity capability', caps.supportsSteppingGranularity);
  await request('launch', { program: lowlevel, interpreter, stopOnEntry: false });
  await waitEvent('initialized');
  await request('setBreakpoints', { source: { path: lowlevel }, breakpoints: [{ line: 10 }] });
  await request('configurationDone');
  const threadId = (await waitEvent('stopped')).body.threadId;
  const top = async () => {
    const f = (await request('stackTrace', { threadId })).body.stackFrames[0];
    return { name: f.name, ref: f.instructionPointerReference, pc: Number(f.instructionPointerReference.split(':')[2]) };
  };
  const listing = async ref => (await request('disassemble', { memoryReference: ref, offset: -100000 })).body.instructions;
  const offset = ins => parseInt(ins.address.split(':')[1], 16);
  const step = async command => {
    await request(command, { threadId, granularity: 'instruction' });
    const { body } = await waitEvent('stopped');
    return { reason: body.reason, ...(await top()) };
  };

  const main = await top();
  const mainDis = await listing(main.ref);
  const calls = mainDis.filter(i => /^call/.test(i.instruction));
  await request('setInstructionBreakpoints', { breakpoints: calls.map(i => ({ instructionReference: i.address })) });
  await request('continue', { threadId });
  await waitEvent('stopped');

  const into = await step('stepIn');
  check('stepIn by instruction enters a call at pc 0', into.reason == 'stepIn' && into.name == 'f' && into.pc == 0, JSON.stringify(into));
  const fList = await listing(into.ref);
  const one = await step('next');
  check('next by instruction moves one instruction', one.reason == 'step' && one.name == 'f' && one.pc == offset(fList[1]), JSON.stringify([one, offset(fList[1])]));

  await request('continue', { threadId });
  await waitEvent('stopped');
  const over = await step('next');
  const after = offset(mainDis[mainDis.indexOf(calls[1]) + 1]);
  check('next by instruction steps over a call', over.reason == 'step' && over.name == 'main' && over.pc == after, JSON.stringify([over, after]));
  await request('disconnect');
  child.kill();
}

/* attached with nothing set: full speed (quickjs patch 025), and pause and breakpoints reach a running program */
{
  const running = join(here, 'cases', 'running.js');
  const elapsed = () => +outputs.map(o => o.output).join('').match(/loop ms (\d+)/)?.[1];
  const sleep = ms => new Promise(resolve => osSetTimeout(resolve, ms));
  const launch = async (file, args = {}) => {
    start();
    outputs.length = 0;
    await request('initialize', { adapterID: 'qjs', linesStartAt1: true, columnsStartAt1: true });
    await request('launch', { program: file, interpreter, stopOnEntry: false, ...args });
    await waitEvent('initialized');
    await request('configurationDone');
  };
  const top = async threadId => (await request('stackTrace', { threadId })).body.stackFrames[0];
  const pause = async () => {
    const t = Date.now();
    await request('pause', { threadId: 1 });
    const e = await waitEvent('stopped');
    return { reason: e.body.reason, threadId: e.body.threadId, ms: Date.now() - t };
  };

  await launch(running);
  for(let n = 0; n < 150 && !(elapsed() >= 0); n++) await sleep(100);
  const attached = elapsed();
  let p = await pause();
  check('pause in a running loop', p.reason == 'pause' && p.ms < 1000, JSON.stringify(p));
  await request('continue', { threadId: p.threadId });
  await request('setBreakpoints', { source: { path: running }, breakpoints: [{ line: 13 }] });
  const hit = await waitEvent('stopped');
  const at = await top(hit.body.threadId);
  check('breakpoint added while running', hit.body.reason == 'breakpoint' && at.line == 13, JSON.stringify([hit.body, at]));
  await request('setBreakpoints', { source: { path: running }, breakpoints: [] });
  await request('continue', { threadId: hit.body.threadId });
  await sleep(200);
  p = await pause();
  check('pause after the breakpoint was removed', p.reason == 'pause' && p.ms < 1000, JSON.stringify(p));
  await request('disconnect');
  child.kill();

  await launch(join(here, 'cases', 'timers.js'));
  await sleep(500);
  p = await pause();
  check('pause between timer callbacks', p.reason == 'pause' && p.ms < 1000, JSON.stringify(p));
  await request('disconnect');
  child.kill();

  await launch(join(here, 'cases', 'waiting.js'));
  await sleep(500);
  p = await pause();
  check('pause in a loop of blocking native calls', p.reason == 'pause' && p.ms < 1000, JSON.stringify(p));
  await request('continue', { threadId: p.threadId });
  await sleep(300);
  await request('setBreakpoints', { source: { path: join(here, 'cases', 'waiting.js') }, breakpoints: [{ line: 3 }] });
  const woke = await waitEvent('stopped');
  check('breakpoint added while the program waits', woke.body.reason == 'breakpoint', JSON.stringify(woke.body));
  await request('disconnect');
  child.kill();

  /* the same loop without a debugger: checking every opcode is more than 10 times slower */
  const std = await import('std');
  const f = std.popen(`${interpreter} '${running}' & sleep 10; kill $!`, 'r');
  const plain = +f.readAsString().match(/loop ms (\d+)/)?.[1];
  f.close();
  check('attached with nothing set runs at about full speed', attached < plain * 4 + 100, JSON.stringify({ attached, plain }));
}

exit(failures ? 1 : 0);
