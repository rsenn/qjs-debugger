const o = { n: 1, list: [1] };
function bump(k) {
  o.n += k;
  return 'done';
}
function twice(x) {
  let y = x;
  y += x;
  return y;
}
function main() {
  bump(5);
  o.list[0] = 7;
  console.log(twice(3), o.n);
}
main();
