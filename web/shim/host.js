/** what the stand-in modules need to know about the server */
export const host = {
  cwd: '/' /* the debugger's working directory */,
  gitignore: null /* text of its .gitignore */,
  app: null,
  changed: null /* () => {} — a file or listing arrived or differs */,
};
