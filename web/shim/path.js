/** web/shim/path.js: the functions of qjs-modules' 'path' that gui/ imports */

import { host } from './host.js';
import { entryType } from './fs.js';

function normalize(path) {
  const absolute = path.startsWith('/');
  const parts = [];

  for(const part of path.split('/')) {
    if(!part || part == '.') continue;
    if(part == '..' && parts.length && parts.at(-1) != '..') parts.pop();
    else if(part != '..' || !absolute) parts.push(part);
  }

  return (absolute ? '/' : '') + parts.join('/') || '.';
}

export const join = (...parts) => normalize(parts.filter(Boolean).join('/'));

export function resolve(...parts) {
  let path = '';
  for(let i = parts.length - 1; i >= 0 && !path.startsWith('/'); i--) if(parts[i]) path = path ? `${parts[i]}/${path}` : parts[i];
  return normalize(path.startsWith('/') ? path : `${host.cwd}/${path}`);
}

export function relative(from, to) {
  const a = resolve(from).split('/').filter(Boolean),
    b = resolve(to).split('/').filter(Boolean);
  let i = 0;
  while(i < a.length && i < b.length && a[i] == b[i]) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/');
}

export const basename = path => path.slice(path.lastIndexOf('/') + 1);

export function dirname(path) {
  const i = path.lastIndexOf('/');
  return i < 0 ? '.' : path.slice(0, i) || '/';
}

export const getcwd = () => host.cwd;
export const gethome = () => '/';
export const isDirectory = path => entryType(resolve(path)) == 'dir';
