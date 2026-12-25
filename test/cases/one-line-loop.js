function f() {
  let i = 0;
  for(;;) {
    if(++i == 5) break;
  }
  let j = 0;
  while(j < 2)
    j++;
  return i + j;
}
console.log(f());
