/**
 * attach.js — attach to a running qjs/qjsm process by pid.
 *
 * The target must be a build that opens a debugger listener when it gets a
 * signal (SIGUSR1 by default; QUICKJS_DEBUG_SIGNAL=USR2|HUP changes it, `none`
 * disables it). The listener is on 127.0.0.1:<port chosen by the kernel>, and
 * the process prints that port to its own stderr, which we cannot read: the
 * new LISTEN socket owned by the pid is found in /proc instead. Without /proc
 * (macOS, BSD) `lsof`, else `ss`, list the sockets; whether the process
 * handles the signal cannot be seen there, so `force` is required.
 *
 * ```js
 * const { host, port } = await attachByPid(1234);          // signals, returns the new listener
 * await attachByPid(1234, { signal: 'USR2', force: true }); // handler check skipped
 * ```
 */

import { kill, platform, readdir, readlink, setTimeout, SIGUSR1, SIGUSR2 } from 'os';
import { open as fopen, popen } from 'std';

/* the numbers of the system this runs on: Linux's USR1 (10) is SIGBUS on the
   BSDs and would kill the target. (`os.platform` says 'linux' there too) */
const SIGNALS = { HUP: 1, USR1: SIGUSR1, USR2: SIGUSR2 };

const hasProc = () => procText('/proc/self/status') !== null;

const POLL_MS = 50;
const TIMEOUT_MS = 5000;

/** whole text of a /proc file (their size is 0, so loadFile would return '') */
function procText(path) {
  const f = fopen(path, 'r');
  if(!f) return null;
  const text = f.readAsString();
  f.close();
  return text;
}

/** signal name or number to its number; throws on an unknown one */
export function signalNumber(signal = 'USR1') {
  const n = /^\d+$/.test(`${signal}`) ? +signal : SIGNALS[`${signal}`.toUpperCase().replace(/^SIG/, '')];
  if(!n) throw new Error(`unknown signal '${signal}' (${Object.keys(SIGNALS).join(', ')})`);
  return n;
}

/** whether the process has a handler installed for `sig` (the SigCgt mask in /proc/PID/status), null when unreadable */
export function hasHandler(pid, sig) {
  const text = procText(`/proc/${pid}/status`);
  const m = text?.match(/^SigCgt:\s*([0-9a-fA-F]+)/m);
  return m ? (BigInt('0x' + m[1]) >> BigInt(sig - 1)) & 1n ? true : false : null;
}

/** socket inodes the process holds open; null when /proc/PID/fd cannot be read */
function socketInodes(pid) {
  const [names, err] = readdir(`/proc/${pid}/fd`);
  if(err) return null;

  const inodes = new Set();
  for(const name of names) {
    const [target] = readlink(`/proc/${pid}/fd/${name}`);
    const m = target?.match(/^socket:\[(\d+)\]$/);
    if(m) inodes.add(m[1]);
  }
  return inodes;
}

/** "0100007F" (little-endian IPv4) or the 32 digit IPv6 form as text */
function hexAddress(hex) {
  if(hex.length == 8) return hex.match(/../g).reverse().map(b => parseInt(b, 16)).join('.');
  return hex == '00000000000000000000000001000000' ? '::1' : hex.toLowerCase();
}

/* "127.0.0.1:1234", "[::1]:1234" or "*:1234" */
function splitAddress(text) {
  const m = text.match(/^\[?(.*?)\]?:(\d+)$/);
  return m && { host: m[1] == '*' || m[1] == '0.0.0.0' ? '127.0.0.1' : m[1], port: +m[2] };
}

/** the sockets in the output of `lsof -nP -a -p PID -iTCP -sTCP:LISTEN -Fn` */
export function parseLsof(text) {
  return text
    .split('\n')
    .filter(line => line[0] == 'n')
    .map(line => splitAddress(line.slice(1)))
    .filter(Boolean);
}

/** the sockets of `pid` in the output of `ss -ltnp` */
export function parseSs(text, pid) {
  const owner = new RegExp(`pid=${pid},`);
  return text
    .split('\n')
    .filter(line => line.startsWith('LISTEN') && owner.test(line))
    .map(line => splitAddress(line.split(/\s+/)[3]))
    .filter(Boolean);
}

function output(command) {
  const f = popen(command, 'r');
  if(!f) return null;
  const text = f.readAsString();
  return { text, status: f.close() };
}

/* lsof exits with 1 when there is nothing to list, so only "not found" counts */
function toolPorts(pid) {
  const lsof = output(`command -v lsof >/dev/null 2>&1 || exit 127; lsof -nP -a -p ${pid} -iTCP -sTCP:LISTEN -Fn 2>/dev/null`);
  if(lsof && lsof.status >> 8 != 127 && lsof.status != 127) return parseLsof(lsof.text);

  const ss = output('ss -ltnp 2>/dev/null');
  return ss && ss.status == 0 ? parseSs(ss.text, pid) : null;
}

/** the LISTEN sockets of `pid` as [{ host, port }], from /proc/PID/net/tcp and tcp6; null if unreadable */
export function listeningPorts(pid) {
  if(!hasProc()) return toolPorts(pid);

  const inodes = socketInodes(pid);
  if(!inodes) return null;

  const found = [];
  for(const table of ['tcp', 'tcp6']) {
    const text = procText(`/proc/${pid}/net/${table}`);
    if(!text) continue;

    for(const line of text.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      /* sl local rem st tx:rx tr:when retrnsmt uid timeout inode */
      if(f.length < 10 || f[3] != '0A' || !inodes.has(f[9])) continue;
      const [addr, port] = f[1].split(':');
      found.push({ host: hexAddress(addr), port: parseInt(port, 16) });
    }
  }
  return found;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * attachByPid: signal the process and return the debugger listener it opens.
 *
 *   number   pid               the target process
 *   string   options.signal    'USR1' (default), 'USR2', 'HUP' or a number
 *   boolean  options.force     send the signal even when no handler is installed
 *   number   options.timeout   ms to wait for the listener (default 5000)
 *
 *   returns  { host, port, reused? }  host is 127.0.0.1 when the listener is on it; reused: true
 *                              when the process was already blocked in accept() (no signal sent)
 *   throws   Error             with the reason: bad pid, not Linux, no handler, no listener
 */
export async function attachByPid(pid, { signal = 'USR1', force = false, timeout = TIMEOUT_MS } = {}) {
  if(!Number.isInteger(pid) || pid <= 0) throw new Error(`invalid pid '${pid}'`);
  if(platform == 'win32') throw new Error('attaching by pid needs signals: not supported on Windows');
  const proc = hasProc();
  if(!proc && !force) throw new Error('without /proc the signal handler of the process cannot be checked: use --force to send the signal anyway');

  const sig = signalNumber(signal);
  const name = Object.keys(SIGNALS).find(k => SIGNALS[k] == sig) ?? sig;

  if(kill(pid, 0) != 0 && (!proc || procText(`/proc/${pid}/status`) === null)) throw new Error(`no process with pid ${pid}`);

  const before = listeningPorts(pid);
  if(!before) throw new Error(proc ? `cannot read /proc/${pid}/fd (not your process?)` : 'listing sockets needs lsof or ss');

  /* a listener from an earlier attempt that nobody accepted: the target is blocked in accept() and
     ignores further signals, so connect to that one instead of waiting for a new one */
  if(before.length && /accept/.test(procText(`/proc/${pid}/wchan`) ?? '')) {
    const waiting = before.find(l => l.host == '127.0.0.1') ?? before[0];
    return { ...waiting, reused: true };
  }

  if(!force && hasHandler(pid, sig) === false)
    throw new Error(
      `process ${pid} has no SIG${name} handler (not a quickjs build with debugger-on-signal, or QUICKJS_DEBUG_SIGNAL differs): ` +
        `the signal would kill it; use --force to send it anyway`,
    );

  if(kill(pid, sig) != 0) throw new Error(`cannot send SIG${name} to ${pid}`);

  const known = new Set(before.map(l => `${l.host}:${l.port}`));

  for(let waited = 0; waited <= timeout; waited += POLL_MS) {
    const fresh = (listeningPorts(pid) ?? []).filter(l => !known.has(`${l.host}:${l.port}`));
    const best = fresh.find(l => l.host == '127.0.0.1') ?? fresh[0];
    if(best) return best;
    await sleep(POLL_MS);
  }

  throw new Error(
    `process ${pid} opened no debugger listener within ${timeout / 1000}s after SIG${name} ` +
      `(QUICKJS_DEBUG_SIGNAL=none disables it, a debugger may already be connected, or the signal is not SIG${name})`,
  );
}

/** the working directory of the process, null when it cannot be read */
export function processCwd(pid) {
  const [target, err] = readlink(`/proc/${pid}/cwd`);
  return err ? null : target;
}
