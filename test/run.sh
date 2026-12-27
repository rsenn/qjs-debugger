#!/bin/sh
# run.sh: batch-mode regression tests for qjs-debugger.
#
#   test/run.sh [INTERPRETER]      default qjsm; set UPDATE=1 to rewrite *.expected
#
# Each test/cases/NAME.dbg is fed to `qjs-debugger --plain -x` on the program in
# NAME.args (flags from NAME.flags). Output (pids normalised) must equal
# NAME.expected and the exit status NAME.status (default 0). Then the library,
# attach, DAP and server-mode checks run.
here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
interp=${1:-qjsm}
sep=';'
export QUICKJS_MODULE_PATH="${QUICKJS_MODULE_PATH:-/usr/local/lib/quickjs$sep/usr/local/lib/$(uname -m)-linux-gnu/quickjs}"
dbg() { qjsm "$root/qjs-debugger.js" -i "$interp" "$@"; }
normalise() { sed -E -e 's/process [0-9]+/process N/' -e 's/"pid":[0-9]+/"pid":0/' -e "s#$here/cases/#./#g"; } # absolute paths of imported modules
pass=0 fail=0

check() { # name ok [detail]
  if [ "$2" = ok ]; then pass=$((pass + 1)); echo "ok   $1"; else fail=$((fail + 1)); echo "FAIL $1 $3"; fi
}

cd "$here/cases" || exit 2
for dbgfile in *.dbg; do
  name=${dbgfile%.dbg}
  flags=$(cat "$name.flags" 2>/dev/null)
  want=$(cat "$name.status" 2>/dev/null || echo 0)
  # shellcheck disable=SC2086
  timeout 60 qjsm "$root/qjs-debugger.js" -i "$interp" --plain $flags --timeout 50 -x "$dbgfile" "$(cat "$name.args")" > "$name.raw" 2>&1
  got=$?
  normalise < "$name.raw" > "$name.actual"
  rm -f "$name.raw"
  [ -n "$UPDATE" ] && cp "$name.actual" "$name.expected"
  if ! diff -u "$name.expected" "$name.actual" > "$name.diff"; then check "$name output" bad "(see test/cases/$name.diff)"
  elif [ "$got" != "$want" ]; then check "$name status" bad "(got $got, want $want)"
  else check "$name" ok; rm -f "$name.actual" "$name.diff"; fi
done

# debuggee output is not captured by default: its stderr stays on stderr; --capture-output
# routes it through the debugger's own stdout
cd "$here/cases" || exit 2
printf 'run\n' > "$here/out.dbg"
printf "console.error('from the debuggee');\n" > "$here/out.js"
dbg --plain -x "$here/out.dbg" "$here/out.js" > "$here/out.1" 2> "$here/out.2"
grep -q '^from the debuggee' "$here/out.2" && ! grep -q '^from the debuggee' "$here/out.1" && check output-inherited ok || check output-inherited bad "(see test/out.1, out.2)"
dbg --plain --capture-output -x "$here/out.dbg" "$here/out.js" > "$here/out.1" 2> "$here/out.2"
grep -q '^from the debuggee' "$here/out.1" && check output-captured ok || check output-captured bad "(see test/out.1, out.2)"
rm -f "$here/out.dbg" "$here/out.js" "$here/out.1" "$here/out.2"

# the symbol scanner of the outline view
if timeout 60 qjsm "$here/outline.test.js"; then check outline ok; else check outline bad; fi

# tab completion and the editing keys of the GUI's command line
if timeout 60 qjsm "$here/completion.test.js" > /dev/null; then check completion ok; else check completion bad "(run: qjsm test/completion.test.js)"; fi

# 'return' and 'watch -l' with the values from the engine need quickjs patch 017
cd "$here/engine" || exit 2
out=$(timeout 60 qjsm "$root/qjs-debugger.js" -i "$interp" --plain --timeout 30 -x return.dbg return.js 2>&1 | sed -E 's/process [0-9]+/process N/')
case $out in
*"This engine cannot force a return."*) echo "skip return (engine without patch 017)" ;;
*) if [ "$out" = "$(cat return.expected)" ]; then check return ok; else check return bad "(run: test/engine/return.dbg)"; fi ;;
esac
cd "$here/cases" || exit 2

# attach by pid without /proc: the lsof and ss parsers
if timeout 60 qjsm "$here/attach-parse.test.js" > /dev/null; then check attach-parse ok; else check attach-parse bad "(run: qjsm test/attach-parse.test.js)"; fi

# library API
if timeout 60 qjsm "$here/lib.test.js" "$interp"; then check library ok; else check library bad; fi

# attach: the debuggee started elsewhere, debugger listens (-e) and connects (-e -c)
printf 'break f.js:3\nrun\nprint a\ncontinue\n' > "$here/attach.dbg"
(dbg -e --plain -a 127.0.0.1:9931 -x "$here/attach.dbg" > "$here/attach1.out" 2>&1) &
sleep 1.5
QUICKJS_DEBUG_ADDRESS=127.0.0.1:9931 "$interp" f.js > /dev/null
wait
grep -q '^\$1 = 20' "$here/attach1.out" && grep -q 'f () at f.js:3' "$here/attach1.out" && check attach-listen ok || check attach-listen bad "(see test/attach1.out)"
QUICKJS_DEBUG_LISTEN_ADDRESS=127.0.0.1:9932 "$interp" f.js > /dev/null &
sleep 1
dbg -e -c --plain -a 127.0.0.1:9932 -x "$here/attach.dbg" > "$here/attach2.out" 2>&1
wait
grep -q '^\$1 = 20' "$here/attach2.out" && grep -q 'f () at f.js:3' "$here/attach2.out" && check attach-connect ok || check attach-connect bad "(see test/attach2.out)"
rm -f "$here/attach.dbg" "$here/attach1.out" "$here/attach2.out"

# an address that cannot be used is reported, the program runs on (quickjs patch 027)
cd "$here/cases" || exit 2
QUICKJS_DEBUG_LISTEN_ADDRESS=127.0.0.1:9933 "$interp" f.js > /dev/null 2>&1 &
target=$!
sleep 1
out=$(QUICKJS_DEBUG_LISTEN_ADDRESS=127.0.0.1:9933 timeout 20 "$interp" -e 'console.log("ran")' 2>&1)
st=$?
kill "$target" 2>/dev/null
wait "$target" 2>/dev/null
case $st:$out in 0:*"cannot listen on 127.0.0.1:9933"*ran*) check attach-port-busy ok ;; *) check attach-port-busy bad "($st $out)" ;; esac
out=$(QUICKJS_DEBUG_ADDRESS=127.0.0.1:1 timeout 20 "$interp" -e 'console.log("ran")' 2>&1)
st=$?
case $st:$out in 0:*"cannot connect to 127.0.0.1:1"*ran*) check attach-unreachable ok ;; *) check attach-unreachable bad "($st $out)" ;; esac

# attach by pid: signal a process, find its new listener, connect (a stand-in target; the real
# runtime needs the quickjs patch 010-sigusr1-ephemeral-port). Refuses a pid without a handler.
printf 'quit\n' > "$here/pid.dbg"
qjsm "$here/attach-target.js" > /dev/null 2>&1 < /dev/null &
target=$!
sleep 1
out=$(timeout 20 qjsm "$root/qjs-debugger.js" --plain --timeout 3 --pid "$target" -x "$here/pid.dbg" 2>&1) # the stand-in never sends the entry stop: the timeout ends it
kill "$target" 2>/dev/null
wait "$target" 2>/dev/null
case $out in *"process $target is waiting on 127.0.0.1:"*) check attach-pid ok ;; *) check attach-pid bad "($out)" ;; esac
sleep 30 &
target=$!
out=$(qjsm "$root/qjs-debugger.js" attach "$target" 2>&1)
kill -0 "$target" 2>/dev/null && alive=yes || alive=no
kill "$target" 2>/dev/null
wait "$target" 2>/dev/null
case $out in *"no SIGUSR1 handler"*) [ $alive = yes ] && check attach-pid-no-handler ok || check attach-pid-no-handler bad "(process was killed)" ;; *) check attach-pid-no-handler bad "($out)" ;; esac
rm -f "$here/pid.dbg"

# breakpoints in a frame that was already running when the debugger attached (quickjs patch 019)
printf 'let i = 0, j = 0;\nfor(;;) {\n  i++;\n  j++;\n}\n' > "$here/spin.js"
printf 'break spin.js:3\ncontinue\nkill\n' > "$here/spin.dbg"
cd "$here" || exit 2
"$interp" spin.js > /dev/null 2>&1 &
target=$!
sleep 1
out=$(timeout 20 qjsm "$root/qjs-debugger.js" --plain --timeout 10 --pid "$target" -x spin.dbg 2>&1)
kill "$target" 2>/dev/null
wait "$target" 2>/dev/null
case $out in *"Breakpoint 1, "*"at spin.js:3"*) check attach-running ok ;; *) check attach-running bad "($out)" ;; esac
rm -f spin.js spin.dbg
cd "$here/cases" || exit 2

if ! command -v python3 > /dev/null; then echo "skip repl-tty (python3 missing)"
elif timeout 60 python3 "$here/repl-tty.py" "$interp" > /dev/null; then check repl-tty ok
else check repl-tty bad "(run: python3 test/repl-tty.py)"; fi

# attach by pid to a process that only waits in its event loop (quickjs patch 029)
cd "$here" || exit 2
printf 'setInterval(() => {}, 1000);\n' > "$here/idle.js"
printf "import * as os from 'os';\nos.setReadHandler(0, () => {});\n" > "$here/wait.js"
printf 'kill\n' > "$here/idle.dbg"
for name in idle wait; do
  if [ $name = idle ]; then
    "$interp" idle.js > /dev/null 2>&1 &
  else
    mkfifo "$here/wait.fifo"
    "$interp" wait.js < "$here/wait.fifo" > /dev/null 2>&1 &
    exec 9> "$here/wait.fifo"
  fi
  target=$!
  sleep 1
  out=$(timeout 20 qjsm "$root/qjs-debugger.js" --plain --timeout 10 --pid "$target" -x idle.dbg 2>&1)
  st=$?
  kill "$target" 2>/dev/null
  wait "$target" 2>/dev/null
  case $st:$out in 0:*"Attached to process $target"* | 0:*"waiting on 127.0.0.1:"*) case $out in *"timed out"*) check attach-$name bad "($out)" ;; *) check attach-$name ok ;; esac ;; *) check attach-$name bad "($st $out)" ;; esac
done
exec 9>&-
rm -f idle.js wait.js idle.dbg wait.fifo
cd "$here/cases" || exit 2

# DAP adapter and server mode
if timeout 60 qjsm "$here/dap-client.js" "$interp" > /dev/null; then check dap ok; else check dap bad "(run: qjsm test/dap-client.js)"; fi
if timeout 150 qjsm "$here/dap-features.js" "$interp" > /dev/null; then check dap-features ok; else check dap-features bad "(run: qjsm test/dap-features.js; needs an engine with patches 011 and 012)"; fi
if python3 -c 'import websockets' 2>/dev/null; then
  if timeout 60 python3 "$here/server-client.py" "$interp" > /dev/null; then check server ok; else check server bad "(run: python3 test/server-client.py)"; fi
  if timeout 60 python3 "$here/server-drop.py" "$interp" > /dev/null; then check server-drop ok; else check server-drop bad "(run: python3 test/server-drop.py)"; fi
else echo "skip server (python3 websockets missing)"; fi

echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
