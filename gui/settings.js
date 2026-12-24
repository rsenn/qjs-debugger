/**
 * gui/settings.js: the GUI options kept across sessions, in
 * $XDG_CONFIG_HOME/qjs-debugger/gui.json. The web UI replaces this module
 * with web/shim/settings.js.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { gethome } from 'path';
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
