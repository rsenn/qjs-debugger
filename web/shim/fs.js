/**
 * web/shim/fs.js: the server's files through GET /source and GET /tree.
 *
 * The requests are synchronous because the panes of gui/ read files that way;
 * the server is normally on the same machine.
 */

import { host } from './host.js';
import { resolve } from './path.js';

const directories = new Set(); /* paths that listings showed to be directories */

function get(url) {
  const xhr = new XMLHttpRequest();
  xhr.open('GET', url, false);
  xhr.send();
  if(xhr.status != 200) throw new Error(`HTTP ${xhr.status} for ${url}`);
  return xhr.responseText;
}

export function readFileSync(file) {
  const path = resolve(file);

  if(path == `${host.cwd}/.gitignore`) {
    if(host.gitignore == null) throw new Error('no .gitignore');
    return host.gitignore;
  }

  return get(`/source?path=${encodeURIComponent(path)}`);
}

export function readdirSync(dir) {
  const path = resolve(dir);
  const { entries } = JSON.parse(get(`/tree?path=${encodeURIComponent(path)}`));

  return entries.map(e => {
    directories[e.dir ? 'add' : 'delete'](`${path}/${e.name}`);
    return e.name;
  });
}

export const entryType = path => (directories.has(path) ? 'dir' : 'file');
