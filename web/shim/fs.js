/**
 * web/shim/fs.js: the server's files through GET /source and GET /tree.
 *
 * gui/ reads files synchronously, a request must not block the page: a read
 * answers from the last response and asks again in the background. Without
 * one yet it throws an Error with `pending` set. host.changed() is called
 * when an answer is new or differs, the panes then read again.
 */

import { host } from './host.js';
import { resolve } from './path.js';

const directories = new Set(); /* paths that listings showed to be directories */
const answers = new Map(); /* url -> { status, text, at } */
const FRESH_MS = 2000; /* an answer this young is not asked for again */
const asking = new Set();
let timer = null; /* several answers make one change */

async function ask(url) {
  if(asking.has(url)) return;
  asking.add(url);

  let answer;
  try {
    const res = await fetch(url);
    answer = { status: res.status, text: await res.text() };
  } catch(e) {
    answer = { status: 0, text: '' };
  }
  asking.delete(url);

  const last = answers.get(url);
  answers.set(url, { ...answer, at: Date.now() });
  if(last && last.status == answer.status && last.text == answer.text) return;

  timer ??= setTimeout(() => ((timer = null), host.changed?.()), 0);
}

function get(url) {
  const answer = answers.get(url);
  if(!answer || Date.now() - answer.at > FRESH_MS) ask(url);

  if(!answer) throw Object.assign(new Error(`not loaded yet: ${url}`), { pending: true });
  if(answer.status != 200) throw new Error(`HTTP ${answer.status} for ${url}`);
  return answer.text;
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
