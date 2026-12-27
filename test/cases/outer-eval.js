/* eval sees the variables of enclosing functions, used or not */
function outer(a) {
  let count = 100;
  {
    const inner = 5;
    return () => {
      return 2;
    };
  }
}
outer(7)();
