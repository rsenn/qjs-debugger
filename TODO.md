- later: disassembly view with stepi, memory view, expandable tooltips and watch values.
- web UI: touch and input methods are only tested with synthetic events in headless browsers, not on a real touch
  screen or with a real IME.
- attach by pid without /proc (lsof/ss): only the parsers are tested, not tried on macOS or BSD.

## Postponed

- jump (set the pc of a frame): not wanted for now (2026-12-25). Notes for it are under goto in the quickjs
  TODO.md.
