/**
 * gui/match.js: the patterns of the files and outline filters. No imports.
 */

const escape = str => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* fnmatch: '*', '?' and '[a-z]' / '[!a-z]', none of them crossing `sep` */
function translate(glob, sep) {
  return glob.replace(/\*|\?|\[([!^]?)(\]?[^\]]*)\]|[\s\S]/g, (m, negate, set) => {
    if(m == '*') return `[^${sep}]*`;
    if(m == '?') return `[^${sep}]`;
    if(set === undefined) return escape(m);
    return `[${negate ? `^${sep}` : ''}${set.replace(/[\\\]^]/g, '\\$&')}]`;
  });
}

/**
 * A test for `pattern`: a substring, or with wildcards an fnmatch pattern of
 * the last parts of a name whose parts `sep` separates. Smartcase.
 */
export function matcher(pattern, sep = '/') {
  const flags = pattern == pattern.toLowerCase() ? 'i' : '';
  let re;

  try {
    re = /[*?]|\[.+\]/.test(pattern) ? new RegExp(`(^|${sep})${translate(pattern, sep)}$`, flags) : new RegExp(escape(pattern), flags);
  } catch(e) {
    return () => false; /* a range out of order */
  }

  return name => re.test(name);
}
