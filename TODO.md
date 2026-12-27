- later: disassembly view with stepi, memory view, expandable tooltips and watch values.
- web UI: touch and input methods are only tested with synthetic events in headless browsers, not on a real touch
  screen or with a real IME.
- attach by pid without /proc (lsof/ss): only the parsers are tested, not tried on macOS or BSD.
- terminal print: the entries of a Map or Set are not shown, the engine sends none; expanding them in the gui has
  the same gap.
- break does not take the scope:name form that info functions and the outline print; only file:line, a function
  name or Class.prototype.method.
- connect: tab completion only knows command names, the program's identifiers and files are missing; the
  server answers 'complete' messages, the REPL's getCompletions is synchronous and cannot wait for them.

## Postponed

- jump (set the pc of a frame): not wanted for now (2026-12-25). Notes for it are under goto in the quickjs
  TODO.md.
