import * as std from 'std';
import * as os from 'os';

let counter = 5;
function work(n) {
  let local = n * 2;
  const obj = { a: 1 };
  return local + obj.a + counter;
}
/* code whose file is gone by the time the debugger asks: only the engine still has its text */
const file = import.meta.url.replace(/^file:\/\//, '').replace(/[^/]*$/, 'gone-ev.js');
std.writeFile ? std.writeFile(file, 'function ev(v) {\n  return v + 1;\n}\n') : std.open(file, 'w').puts('function ev(v) {\n  return v + 1;\n}\n');
std.loadScript(file);
os.remove(file);
console.log('to stdout');
console.error('to stderr');
work(3);
globalThis.ev(1);
