function twice(x) {
  const y = x * 2;
  return y;
}
function main() {
  let a = twice(1);
  let b = twice(a);
  a += b;
  b += a;
  console.log(a, b);
}
main();
