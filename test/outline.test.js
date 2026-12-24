/* outline.test.js: the symbol scanner behind the GUI's outline view */
import { exit } from 'std';
import { matcher } from '../gui/match.js';
import { outline } from '../gui/outline.js';

const source = `#!/usr/bin/env qjsm
const re = /[(){}]/g, text = \`a \${ { b: 1 }.b } {\`;
let { one, two: three } = load();
export class Pane extends mix({ a: 1 }) {
  #cache = new Map();
  static limit = 5
  constructor({ a = 1, f = () => 0 } = {}) {
    super();
    const local = a;
    if(local) { this.go(); }
    Object.assign(this, {
      onSize(w) {
        const half = w => w / 2;
      },
    });
  }
  get size() { return 1; }
  delete(key) {
    let i;
    return key / 2 / 1;
  }
  handler = async e => {};
}
export default async function main() {
  list.map(x => x);
  function inner() {}
}
const api = { run() {}, stop: function() {} };
proto.draw = function() {};
`;

const got = outline(source).map(s => `${s.kind} ${s.label} ${s.line} ${s.bodyLine}`);
const want = `data re 2 2
data text 2 2
data one 3 3
data three 3 3
class Pane 4 4
data Pane:#cache 5 5
data Pane:limit 6 6
function Pane:constructor 7 8
function Pane:constructor:onSize 12 13
function Pane:constructor:onSize:half 13 13
function Pane:size 17 17
function Pane:delete 18 20
function Pane:handler 22 22
function main 24 25
function main:inner 26 26
data api 28 28
function api:run 28 28
function api:stop 28 28
function proto.draw 29 29`.split('\n');

let failed = got.length != want.length;
for(let i = 0; i < Math.max(got.length, want.length); i++)
  if(got[i] != want[i]) (failed = true), console.log(`got '${got[i]}', want '${want[i]}'`);
/* pattern, separator, name, matches */
for(const [pattern, sep, name, hit] of [
  ['tre', '/', 'gui/tree-pane.js', true],
  ['*.js', '/', 'gui/tree-pane.js', true],
  ['tree*', '/', 'gui/tree-pane.js', true],
  ['gui*', '/', 'gui/tree-pane.js', false],
  ['gu?/*.js', '/', 'gui/tree-pane.js', true],
  ['[st]*-pane.js', '/', 'gui/tree-pane.js', true],
  ['[!t]ree*', '/', 'gui/tree-pane.js', false],
  ['Tree', '/', 'gui/tree-pane.js', false],
  ['draw*', ':', 'TreePane:drawHeader', true],
  ['Tree*:draw', ':', 'TreePane:draw', true],
  ['[Sym', ':', 'A:[Symbol.iterator]', true],
  ['(', ':', 'A:b', false],
])
  if(matcher(pattern, sep)(name) != hit) (failed = true), console.log(`'${pattern}' on '${name}': want ${hit}`);

exit(failed ? 1 : 0);
