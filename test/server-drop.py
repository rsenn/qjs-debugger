#!/usr/bin/env python3
"""server-drop.py: `qjs-debugger -m server` survives a client that disconnects before its answer arrives.

    python3 test/server-drop.py [interpreter] [port]

A 'browser' client sends a slow evaluate and closes at once; the engine's
reply then has no socket to go to (this used to end the server with an
unhandled "socket is closed" rejection). Afterwards the server must still
be running and answer a new client. Exit status 0 when it does.
"""
import asyncio, json, os, subprocess, sys

import websockets

here = os.path.dirname(os.path.abspath(__file__))
interpreter = sys.argv[1] if len(sys.argv) > 1 else 'qjsm'
port = int(sys.argv[2]) if len(sys.argv) > 2 else 8996
program = os.path.join(here, 'cases', 'f.js')
failures = 0


def check(what, ok, detail=''):
    global failures
    print(('ok   ' if ok else 'FAIL ') + what + ('' if ok else ' ' + str(detail)))
    failures += 0 if ok else 1


async def connect():
    for _ in range(50):
        try:
            return await websockets.connect(f'ws://127.0.0.1:{port}/debug', subprotocols=['browser'])
        except OSError:
            await asyncio.sleep(0.2)
    return None


async def main():
    server = subprocess.Popen(
        ['qjsm', os.path.join(here, '..', 'qjs-debugger.js'), '-m', 'server', '-p', str(port), '-i', interpreter, program],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        ws = await connect()
        check('connect', ws is not None)
        if ws is None:
            return
        await asyncio.sleep(1)  # the engine parks at its entry stop
        slow = 'var t=Date.now();while(Date.now()-t<1200);1'
        await ws.send(json.dumps({'type': 'request', 'request': {'request_seq': 1, 'command': 'evaluate', 'args': {'expression': slow, 'frameId': 0}}}))
        await asyncio.sleep(0.2)
        await ws.close()
        await asyncio.sleep(2.5)  # the reply arrives for a client that is gone
        check('server alive after the client dropped', server.poll() is None, f'exit status {server.poll()}')

        ws = await connect() if server.poll() is None else None
        if ws is None:
            check('a new client is still answered', False, 'server is down')
            return
        async with ws:
            await ws.send(json.dumps({'type': 'command', 'line': 'info breakpoints'}))
            ok = False
            for _ in range(8):
                msg = await asyncio.wait_for(ws.recv(), 5)
                if isinstance(msg, str) and 'No breakpoints' in msg:
                    ok = True
                    break
            check('a new client is still answered', ok)
    finally:
        server.kill()
        server.wait()


try:
    asyncio.run(main())
except Exception as e:  # noqa: BLE001
    check('session', False, repr(e))
sys.exit(1 if failures else 0)
