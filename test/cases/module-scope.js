import { k } from './module-scope-lib.mjs';
let count = 1;
function helper() {
  return count + k;
}
function g() {
  return 7;
}
function outer() {
  let count = 100;
  const inner = () => {
    return 2;
  };
  return inner();
}
function h() {
  return 3;
}
console.log(g() + h() + outer() + helper() + k);
