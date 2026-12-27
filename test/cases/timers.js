let i = 0;
function tick() {
  i++;
  setTimeout(tick, 1);
}
tick();
