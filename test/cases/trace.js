function f(n) {
  const sq = n * n;
  return sq + 1;
}
let t = 0;
for(let i = 0; i < 4; i++) t += f(i);
console.log('total', t);
