const n = 10n, z = 0n, s = Symbol('tag');
function f() {
  const h = { n, s };
  return h;
}
for(let i = 0; i < 2; i++) f();
