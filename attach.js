/**
 * attach.js — attach to a running qjs/qjsm process by pid (Linux).
 *
 * The target must be a build that opens a debugger listener when it gets a
 * signal (SIGUSR1 by default; QUICKJS_DEBUG_SIGNAL=USR2|HUP changes it, `none`
 * disables it). The listener is on 127.0.0.1:<port chosen by the kernel>, and
 * the process prints that port to its own stderr, which we cannot read: the
 * new LISTEN socket owned by the pid is found in /proc instead.
 *
 * ```js
 * const { host, port } = await attachByPid(1234);          // signals, returns the new listener
 * await attachByPid(1234, { signal: 'USR2', force: true }); // handler check skipped
 * ```
 */

import { kill, readdir, readlink, setTimeout } from 'os';
import { open as fopen } from 'std';

/* Linux signal numbers; `os` only exports some of them */
const SIGNALS = { HUP: 1, USR1: 10, USR2: 12 };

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

/** the LISTEN sockets of `pid` as [{ host, port }], from /proc/PID/net/tcp and tcp6; null if unreadable */
export function listeningPorts(pid) {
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
  if(procText('/proc/self/status') === null) throw new Error('attaching by pid is only supported on Linux (needs /proc)');

  const sig = signalNumber(signal);
  const name = Object.keys(SIGNALS).find(k => SIGNALS[k] == sig) ?? sig;

  if(kill(pid, 0) != 0 && procText(`/proc/${pid}/status`) === null) throw new Error(`no process with pid ${pid}`);

  const before = listeningPorts(pid);
  if(!before) throw new Error(`cannot read /proc/${pid}/fd (not your process?)`);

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
