let x = 0;
function f(i) {
  x += i;
}
function h(i) {
  return i;
}
for(let i = 0; i < 6; i++) f(i);
h(1);
try {
  throw new Error('caught');
} catch(e) {}
function g() {
  throw new TypeError('boom');
}
g();
