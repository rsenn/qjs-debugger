/** web/shim/settings.js: gui/settings.js on the browser's localStorage */

const KEY = 'qjs-debugger.gui';

export function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) ?? {};
  } catch(e) {
    return {};
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch(e) {}
}

const HISTORY = 'qjs-debugger.history';

export function loadHistory() {
  try {
    return JSON.parse(localStorage.getItem(HISTORY)) ?? [];
  } catch(e) {
    return [];
  }
}

export function appendHistory(line) {
  try {
    localStorage.setItem(HISTORY, JSON.stringify([...loadHistory(), line].slice(-1000)));
  } catch(e) {}
}
