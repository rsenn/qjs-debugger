function f(n) {
  let t = 0;
  for(let i = 0; i < n; i++)
    t += i;
  return t;
}
globalThis.buf = new Uint8Array([1, 2, 3, 4]);
globalThis.cfg = { count: 0, name: 'a' };
function main() {
  f(2);
  cfg.count = 5;
  buf[1] = 99;
  cfg.name = 'b';
  f(1);
}
main();
