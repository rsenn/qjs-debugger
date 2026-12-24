/**
 * gui/settings.js: the GUI options kept across sessions, in
 * $XDG_CONFIG_HOME/qjs-debugger/gui.json. The web UI replaces this module
 * with web/shim/settings.js.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { basename, extname, gethome } from 'path';
import { getenv } from 'std';

const configHome = () => getenv('XDG_CONFIG_HOME') || `${gethome()}/.config`;

/** the stored object, {} when there is none or it cannot be read */
export function loadSettings() {
  try {
    return JSON.parse(readFileSync(`${configHome()}/qjs-debugger/gui.json`, 'utf-8')) ?? {};
  } catch(e) {
    return {};
  }
}

/** store `settings`; a failure is ignored, the options then last one session */
export function saveSettings(settings) {
  const dir = `${configHome()}/qjs-debugger`;

  try {
    for(const path of [configHome(), dir])
      try {
        mkdirSync(path);
      } catch(e) {}
    writeFileSync(`${dir}/gui.json`, JSON.stringify(settings, null, 2) + '\n');
  } catch(e) {}
}

/* the terminal REPL's history file, so both see the same lines */
function historyFile() {
  const me = scriptArgs[0] ?? 'qjsm';
  return `${getenv('HOME') || gethome()}/.${basename(me, extname(me))}_history`;
}

/** the command lines of earlier sessions, oldest first */
export function loadHistory() {
  try {
    return readFileSync(historyFile(), 'utf-8')
      .split('\n')
      .filter(line => line.trim());
  } catch(e) {
    return [];
  }
}

/** add a line to the history file */
export function appendHistory(line) {
  try {
    writeFileSync(historyFile(), [...loadHistory(), line].slice(-1000).join('\n') + '\n');
  } catch(e) {}
}
