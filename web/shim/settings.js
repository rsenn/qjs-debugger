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
