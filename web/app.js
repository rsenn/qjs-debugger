/**
 * web/app.js: entry point of the NanoVG web UI of `qjs-debugger -m server`.
 *
 * Connects the RemoteDebugger, loads the fonts into NanoVG's file system and
 * runs gui/main.js's GuiApp on it.
 */

import { writeFile } from 'nanovg';
import { FONT_PATHS, UI_FONT_PATHS } from '/gui/theme.js';
import { host } from '/shim/host.js';
import { RemoteDebugger } from '/remote-debugger.js';

const message = document.getElementById('message');

async function main() {
  const dbg = new RemoteDebugger(`${location.protocol == 'https:' ? 'wss' : 'ws'}://${location.host}/debug`);

  /* the first state has the working directory, which the file tree starts in */
  await dbg.connect();

  for(const [name, path] of [
    ['mono', FONT_PATHS[0]],
    ['ui', UI_FONT_PATHS[0]],
  ]) {
    const res = await fetch(`/font?name=${name}`);
    if(res.ok) writeFile(path, new Uint8Array(await res.arrayBuffer()));
  }

  /* imported late: the panes read the server's files while they are built */
  const { GuiApp } = await import('/gui/main.js');
  const app = new GuiApp(dbg);
  app.embedded = true;
  app.initWindow();
  app.start();
  dbg.attach(app);
  host.changed = () => app.refreshFiles();
  message.remove();
  host.app = app; /* for the console of the browser, and tests */
}

main().catch(err => {
  message.textContent = `${err?.message ?? err}`;
  console.error(err);
});
