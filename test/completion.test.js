/**
 * completion.test.js: tab completion of the command interpreter and the
 * editing keys of the GUI's command line.
 */

import { exit } from 'std';
import { Debugger } from '../debugger.js';
import { CommandLine } from '../gui/command-line.js';

let failures = 0;

function check(what, got, want) {
  const ok = JSON.stringify(got) == JSON.stringify(want);

  if(!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
}

const dbg = new Debugger();
dbg.identifiers = ['speed', 'spin'];
const complete = line => dbg.getCompletions(line, line.length).tab;

check('command name', complete('dis'), ['disable', 'display']);
check('info subcommand', complete('info br'), ['breakpoints']);
check('set subcommand', complete('set v'), ['var']);
check('identifier in watch', complete('watch sp'), ['speed', 'spin']);
check('identifier after if', complete('break a.js:3 if spe'), ['speed']);
check('identifier in set var', complete('set var spi'), ['spin']);

const app = { ctrlPressed: false, console: [] };
const { KEYS } = CommandLine;
const submitted = [];
const line = new CommandLine({ onSubmit: (a, text) => submitted.push(text) });
const ctrl = key => ((app.ctrlPressed = true), line.handleKey(app, key), (app.ctrlPressed = false), [line.text, line.cursor]);
const type = text => [...text].forEach(c => line.handleChar(c.codePointAt(0)));
const letter = c => c.charCodeAt(0);

line.setHistory(['break f.js:3', 'print a', 'break g']);
type('br');
line.handleKey(app, KEYS.PAGE_UP);
check('history prefix search', line.text, 'break g');
line.handleKey(app, KEYS.PAGE_UP);
check('history prefix search again', line.text, 'break f.js:3');
check('ctrl-u', ctrl(letter('U')), ['', 0]);
type('print one two');
check('ctrl-left', ctrl(KEYS.LEFT), ['print one two', 10]);
check('ctrl-w', ctrl(letter('W')), ['print two', 6]);
check('ctrl-y', ctrl(letter('Y')), ['print one two', 10]);
check('ctrl-a', ctrl(letter('A')), ['print one two', 0]);
check('ctrl-k', ctrl(letter('K')), ['', 0]);
line.setHistory(['break g']); /* back to the newest end */
check('ctrl-p', ctrl(letter('P')), ['break g', 7]);

exit(failures ? 1 : 0);
