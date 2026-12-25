function f() {
  let i = 0;
  for(;;) {
    i++;
    if(i > 2000) return i;
  }
}
console.log(f());
