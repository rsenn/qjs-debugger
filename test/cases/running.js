import * as std from 'std';
let i = 0;
function loop() {
  let s = 0;
  for(let k = 0; k < 5000000; k++) s += k & 1;
  return s;
}
let t = Date.now();
loop();
console.log('loop ms ' + (Date.now() - t));
std.out.flush();
function tick() {
  i++;
}
for(;;) tick();
