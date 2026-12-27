import { Shape, twice } from './search-lib.js';
function outer() {
  function innerArea() { return twice(Shape.unit().area()); }
  return innerArea();
}
outer();
