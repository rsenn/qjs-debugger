const top = 1;
var v = { a: 1 };
globalThis.mine = [1, 2];
function outer() { let count = 100, unused = 2, o = { k: 1 }; return function inner(p) { return count + o.k + top + p; }; }
outer()(1);
