function f(i) {
  return i * 2;
}
let s = 0;
for(let i = 0; i < 5; i++) s += f(i);
console.log(s);
