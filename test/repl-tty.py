#!/usr/bin/env python3
"""The REPL on a terminal: what only shows when stdin is a tty."""
import os
import pty
import select
import signal
import sys
import time

here = os.path.dirname(os.path.abspath(__file__))
interpreter = sys.argv[1] if len(sys.argv) > 1 else 'qjsm'
failures = 0


def check(name, ok, detail=''):
    global failures
    print('ok  ' if ok else 'FAIL', name, '' if ok else detail)
    failures += not ok


def read(fd, seconds):
    out, end = b'', time.time() + seconds
    while time.time() < end:
        if select.select([fd], [], [], 0.05)[0]:
            try:
                out += os.read(fd, 4096)
            except OSError:
                break
    return out.decode(errors='replace')


pid, fd = pty.fork()
if pid == 0:
    os.execvp('qjsm', ['qjsm', os.path.join(here, '..', 'qjs-debugger.js'), '-i', interpreter,
                       os.path.join(here, 'cases', 'f.js')])
try:
    start = read(fd, 2)
    os.write(fd, b'pri\t')
    typed = read(fd, 1)
    check('tab completes a command', 'print' in typed, repr(start + typed))
    check('no JavaScript preview of a command', 'Function' not in typed, repr(typed))
    os.write(fd, b'\x15quit\r')
    read(fd, 1)
finally:
    if os.waitpid(pid, os.WNOHANG)[0] == 0:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
sys.exit(1 if failures else 0)
