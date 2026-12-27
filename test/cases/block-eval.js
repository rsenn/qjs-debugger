/* eval sees the locals of the block the program is stopped in */
function g() {
  let x = 100;
  {
    let x = 2;
    x++;
  }
  {
    let y = 3;
    y++;
  }
  for(let i = 0; i < 2; i++) {
    {
      let z = 10 + i;
      z;
    }
    {
      let z = 20 + i;
      z;
    }
  }
  x++;
}
g();
