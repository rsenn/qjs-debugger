let x = 1;
function f() {
  {
    let x = 2;
    x++;
  }
  {
    let y = 3;
    y++;
  }
}
f();
console.log(x);
