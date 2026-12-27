#!/usr/bin/env python3
"""server-client.py: drives `qjs-debugger -m server` over its JSON WebSocket protocol.

    python3 test/server-client.py [interpreter] [port]

Starts the server on test/cases/f.js, connects with the 'debugger'
subprotocol (one JSON document per frame), sets a breakpoint on line 3,
continues to it, evaluates `a + b` and lets the program finish.
A second server on the next port is then driven by `qjs-debugger connect`.
Exit status 0 when every check passed.
"""
import asyncio, json, os, subprocess, sys, tempfile, time

import websockets

here = os.path.dirname(os.path.abspath(__file__))
interpreter = sys.argv[1] if len(sys.argv) > 1 else 'qjsm'
port = int(sys.argv[2]) if len(sys.argv) > 2 else 8997
program = os.path.join(here, 'cases', 'f.js')
failures = 0
seq = 0
backlog = []  # events that arrived while a response was awaited


def check(what, ok, detail=''):
    global failures
    print(('ok   ' if ok else 'FAIL ') + what + ('' if ok else ' ' + str(detail)))
    failures += 0 if ok else 1


async def event(ws, kind, timeout=20):
    """next engine event of type `kind` (others are skipped)"""
    for i, ev in enumerate(backlog):
        if ev['type'] == kind:
            return backlog.pop(i)
    while True:
        msg = json.loads(await asyncio.wait_for(ws.recv(), timeout))
        if msg.get('type') == 'event':
            if msg['event']['type'] == kind:
                return msg['event']
            backlog.append(msg['event'])


async def request(ws, command, args=None, timeout=20):
    global seq
    seq += 1
    await ws.send(json.dumps({'type': 'request', 'request': {'request_seq': seq, 'command': command, 'args': args or {}}}))
    while True:
        msg = json.loads(await asyncio.wait_for(ws.recv(), timeout))
        if msg.get('type') == 'response' and msg.get('request_seq') == seq:
            return msg
        if msg.get('type') == 'event':
            backlog.append(msg['event'])


async def main():
    server = subprocess.Popen(
        ['qjsm', os.path.join(here, '..', 'qjs-debugger.js'), '-m', 'server', '-p', str(port), '-i', interpreter, program],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(50):
            try:
                ws = await websockets.connect(f'ws://127.0.0.1:{port}/', subprotocols=['debugger'])
                break
            except OSError:
                await asyncio.sleep(0.2)
        else:
            check('connect', False)
            return

        async with ws:
            check('connect', True)
            # the entry stop: live, or replayed when the engine got there first
            entry = await event(ws, 'StoppedEvent')
            check('entry stop', entry.get('type') == 'StoppedEvent', entry)

            await ws.send(json.dumps({'type': 'breakpoints', 'breakpoints': {'path': program, 'breakpoints': [{'line': 3}]}}))
            await request(ws, 'continue')
            stop = await event(ws, 'StoppedEvent')
            check('stopped on breakpoint', stop.get('reason') == 'breakpoint', stop)

            stack = (await request(ws, 'stackTrace'))['body']
            check('stackTrace line 3 in f', stack[0]['line'] == 3 and stack[0]['name'] == 'f', stack[:1])

            ev = (await request(ws, 'evaluate', {'expression': 'a + b', 'frameId': 0}))['body']
            check('evaluate a + b', ev.get('result') == '60', ev)

            late = await websockets.connect(f'ws://127.0.0.1:{port}/', subprotocols=['debugger'])
            async with late:
                backlog.clear()
                replay = await event(late, 'StoppedEvent', 5)
                check('late client gets the current stop', replay.get('reason') == 'breakpoint', replay)

            await request(ws, 'continue')
            await event(ws, 'terminated')
            check('terminated', True)
    finally:
        server.kill()
        server.wait()


def cli():
    """`connect`: the terminal commands of the same server, from a second process"""
    debugger = ['qjsm', os.path.join(here, '..', 'qjs-debugger.js')]
    server = subprocess.Popen(debugger + ['-m', 'server', '-p', str(port - 3), '-i', interpreter, program],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def connect(commands):
        for _ in range(50):
            run = subprocess.run(debugger + ['connect', str(port - 3), '--plain'], input=commands,
                                 capture_output=True, text=True, timeout=30)
            if 'no debugger server' not in run.stdout:
                break
            time.sleep(0.2)
        return run

    try:
        first = connect(f'break {program}:3\nquit\n')
        check('cli sets a breakpoint', 'Breakpoint 1 at' in first.stdout and first.returncode == 0, first.stdout)
        second = connect('continue\nprint a + b\nlist\nrun\n')
        check('cli stops at it, later client', '$1 = 60' in second.stdout and 'f () at' in second.stdout, second.stdout)
        check('cli refuses run', 'use "continue"' in second.stdout and second.returncode == 1, second.stdout)
        check('cli leaves the server running', server.poll() is None)
    finally:
        server.kill()
        server.wait()


def startup():
    """--host, and a command that arrives before the program entry is reached"""
    debugger = ['qjsm', os.path.join(here, '..', 'qjs-debugger.js')]
    # an interpreter that is late: the first command comes before the engine
    late = tempfile.NamedTemporaryFile('w', suffix='.sh', delete=False)
    late.write('#!/bin/sh\nsleep 2\nexec %s "$@"\n' % interpreter)
    late.close()
    os.chmod(late.name, 0o755)
    for host, run_by in [('0.0.0.0', interpreter), ('127.0.0.2', late.name)]:
        server = subprocess.Popen(debugger + ['-m', 'server', '-p', str(port - 4), '--host', host, '-i', run_by, program],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        address = '127.0.0.2:%d' % (port - 4)
        try:
            for _ in range(100):
                run = subprocess.run(debugger + ['connect', address, '--plain'], input='step\nbt\n',
                                     capture_output=True, text=True, timeout=30)
                if 'no debugger server' not in run.stdout:
                    break
                time.sleep(0.1)
            check('--host %s, step from the entry' % host, '#0 f () at %s:1' % program in run.stdout, run.stdout)
        finally:
            server.kill()
            server.wait()
    os.unlink(late.name)


try:
    asyncio.run(main())
    cli()
    startup()
except Exception as e:  # noqa: BLE001
    check('session', False, repr(e))
sys.exit(1 if failures else 0)
