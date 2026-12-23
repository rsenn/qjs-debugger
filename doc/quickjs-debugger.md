# The QuickJS debugger protocol

The debugger is built into the QuickJS engine (`quickjs-debugger.c`, hooks in `quickjs.c` of
the quickjs repository) and compiled in when `QUICKJS_DEBUGGER` is defined. The engine is the
server: it runs the program, reports why it stopped and answers requests while it is stopped.
A client (this repository's adapters) sends breakpoints and requests.

This document describes the **engine protocol**. How the DAP adapter (`vscode-dap.js`) maps
the Debug Adapter Protocol onto it is in the last chapter. The same text, in Texinfo, is
`doc/debugger.texi` in the quickjs repository.

## 1. Starting a session

The debugger is enabled with environment variables, read once by the process that runs the
program (`qjs`, `qjsm`):

| variable | meaning |
| --- | --- |
| `QUICKJS_DEBUG_ADDRESS=host:port` | the process **connects** to a client that is already listening (port default 9229) |
| `QUICKJS_DEBUG_LISTEN_ADDRESS=host:port` | the process **listens** and waits for one client before running the program. Port 0 picks an ephemeral port |
| `QUICKJS_DEBUG_SIGNAL=USR1\|USR2\|HUP\|none` | late attach (POSIX only), see below. Default `USR1` |
| `QUICKJS_DEBUG_SIGNAL_ADDRESS=host:port` | listen address for the signal attach, default `127.0.0.1:0` |
| `QUICKJS_DEBUG_KEEP_SOURCE=1` | keep the text of every compiled script and module so `source` can serve it. Implied by the two address variables |

Whenever the engine listens it prints one line on stderr, so a port chosen by the system can
be read back (or found with `ss -ltnp` / `netstat`):

```
quickjs debugger waiting for connection on 127.0.0.1:41231 (pid 4711)
```

### Late attach by signal

A process started **without** the address variables installs a handler for the signal
(`QUICKJS_DEBUG_SIGNAL`, default SIGUSR1; `none` installs none). The handler only sets a flag.
At the next interrupt poll the engine opens a listener, prints the line above and blocks until
one client has connected. `qjs-debugger attach <pid>` / `--pid PID` does exactly this: send
the signal, read the port from the process, connect.

Limits of a late attach: functions that are already running when the client attaches keep the
non-debug opcode dispatch, so breakpoints and steps in those frames do not work. A breakpoint
in the top level code of a script that is already running never fires. Functions entered after
the attach are fully debuggable. A late-attached process serves `source` only when
`QUICKJS_DEBUG_KEEP_SOURCE` was set at startup.

## 2. Transport and framing

A byte stream (TCP). Both directions use the same framing:

```
LLLLLLLL\n JSON \n
```

`LLLLLLLL` is the length of `JSON` plus its trailing newline, eight lowercase hex digits,
followed by a newline. The prefix is always 9 bytes. Example:

```
0000005a
{"type":"event","event":{"type":"StoppedEvent","reason":"entry","thread":94...}}
```

The engine sends nothing unsolicited except events. While the program runs it does not read
the socket except at check points between opcodes (that is how `pause` gets through). Messages
are processed while the engine is stopped, which includes the initial stop right after connect.

## 3. Message types

Every message is a JSON object with a `type` field.

Engine to client:

| `type` | shape | meaning |
| --- | --- | --- |
| `event` | `{"type":"event","event":{...}}` | see section 4 |
| `response` | `{"type":"response","request_seq":N,"body":V}` | answer to a `request`; `body` is absent when the request has no result |
| `breakpoints` | `{"type":"breakpoints","breakpoints":{...}}` | answer to a `breakpoints` read (3.2) |

Client to engine:

| `type` | meaning |
| --- | --- |
| `request` | `{"type":"request","request":{"request_seq":N,"command":"name","args":{...}}}`, answered by exactly one `response`. An unknown command gets **no** response |
| `continue` | resume, no response. Prefer the `continue` *request*: it sets the step state so a breakpoint at the current pc does not stop twice |
| `breakpoints` | line breakpoints of one file (5.1) |
| `functionBreakpoints` | function breakpoints (5.2) |
| `stopOnException` | exception breakpoints (5.3) |

## 4. Events

All are `{"type":"event","event":{"type":T, ...}}`.

**StoppedEvent** `{"type":"StoppedEvent","reason":R,"thread":id}`. The program is stopped; the
engine waits for messages until `continue`, a resuming request or a step request. `thread` is
the numeric identity of the stopped context (as in `threads`). Reasons:

| reason | when |
| --- | --- |
| `entry` | once, on connect, before the program runs |
| `breakpoint` | a line breakpoint (condition and hit count passed) |
| `function breakpoint` | entry of a function with a function breakpoint |
| `exception` | a throw, depending on `stopOnException` |
| `pause` | answer to the `pause` request |
| `step` | end of `next` or `stepOut` |
| `stepIn` | end of `stepIn` (also `stepIn` with `targetId`) |

**ThreadEvent** `{"type":"ThreadEvent","reason":"new"|"exited","thread":id}`: a JSContext of
the runtime was created or freed (not sent for the engine's own debugging context).

## 5. Breakpoints

### 5.1 Line breakpoints

One message per source file; it replaces the whole list of that file:

```json
{"type":"breakpoints",
 "breakpoints":{"path":"/abs/file.js",
                "breakpoints":[{"line":12},
                               {"line":20,"condition":"i == 3"},
                               {"line":30,"hitCondition":">=2"}]}}
```

Each record is kept exactly as sent. Keys the engine uses:

| key | meaning |
| --- | --- |
| `line` | 1-based line |
| `condition` | JavaScript expression evaluated in the top frame; stop only when truthy. If it **throws**, the engine stops. Evaluation does not re-enter the debugger |
| `hitCondition` | checked after `condition` passed, against the hit count including this hit: `N` or `==N`, `>N`, `>=N`, `<N`, `<=N`, `%N` (every Nth). Unparsable: always stops |
| `hits` | set by the engine, do not send. A re-sent record with the same `line` and the same `hitCondition` keeps its count |

Other keys (e.g. `logMessage`) are kept but ignored; log points are the adapter's job. With
several records on one line the breakpoint stops if any of them wants to. `path` must be the
file name the function was compiled with; a relative name is also resolved by `realpath`.

Reading back: `{"type":"breakpoints","path":"/abs/file.js"}` is answered by
`{"type":"breakpoints","breakpoints":DATA}` with the stored record
(`{breakpoints:[...],dirty:N}`) or nothing.

### 5.2 Function breakpoints

```json
{"type":"functionBreakpoints",
 "breakpoints":[{"name":"f"},
                {"name":"A.run","condition":"n > 1","hitCondition":"3"}]}
```

Replaces the whole list. A record matches at function entry when `name` equals the function's
name; `A.b` also matches a function called `b` (methods carry no class name in bytecode).
`condition`/`hitCondition` work as in 5.1, counters survive a re-send by `name`. Stop reason
`function breakpoint`. If a line breakpoint sits on the entry line, it wins and the function
breakpoint is not counted. The engine cannot tell whether a name exists (the function may not
be loaded yet), so there is no verification answer; the adapter answers `verified:true`.

### 5.3 Exception breakpoints

```json
{"type":"stopOnException","stopOnException":true,"uncaughtOnly":false}
```

`stopOnException` stops at a throw (reason `exception`). `uncaughtOnly` (optional, default
false) restricts it to exceptions nothing catches. That is decided while unwinding: the engine
looks for a catch handler in the value stack of every bytecode frame up to the first native
caller; with none, it stops where the exception leaves the outermost bytecode frame. That is
**not** the throw site (the stack of the throw is in `exceptionInfo`). Limits: a throw in an
async function counts as uncaught; an exception inside `try`/`finally` counts as caught.

## 6. Requests

Valid only while the engine is stopped. `frameId` is the index in the `stackTrace` list (0 is
the top frame). Failures are answered with a body holding `error` (string) where noted.

### 6.1 Execution control

All answer with an empty response and resume the program.

| command | |
| --- | --- |
| `continue` | run to the next stop |
| `next` | step over: next line in the same frame or a shallower one |
| `stepIn` | stop at the next line of any frame. With `args.targetId` (from `stepInTargets`) it first runs to that call, then steps into it |
| `stepOut` | run until the current function returns, stop in the caller |
| `pause` | not a resume: answers at once and sends a `StoppedEvent` with reason `pause` |

### 6.2 Stack and variables

| command | args | answer |
| --- | --- | --- |
| `stackTrace` | none | frames `[{id,name,filename,line}]`, top first. Native frames: name `(native)`, no filename |
| `scopes` | `{frameId}` | `[{name,reference,expensive}]`: `Local` (`(frame<<2)+1`), `Closure` (`+2`), `Global` (`+0`, expensive). References below `stackDepth<<2` denote these scopes |
| `variables` | `{variablesReference,filter?,start?,count?}` | `[{name,value,type,variablesReference,indexedVariables?}]`. `type`: `string integer float boolean null undefined object`. An object has a reference > 0; arrays have `indexedVariables` and the value `Array (n)`. Only filter `indexed` (with `start`,`count`) is supported, any other returns all own string and symbol properties. References are valid only until the program resumes |
| `evaluate` | `{frameId,expression}` | `{result,type,variablesReference}`. A thrown exception is returned as the result value, not as an error |
| `setVariable` | `{variablesReference,name,value,frameId?}` | `{value,type,variablesReference}` or `{error}` |
| `setExpression` | `{frameId,expression,value}` | like `setVariable` |
| `exceptionInfo` | none | description of the last exception stop (below) |

`setVariable`: `value` is an expression string. In a scope reference the engine evaluates
`name = (value)` in that frame, which writes back to locals and closure variables; Global and
object references use a property set. `this`, `<exception>` and names that are not identifiers
cannot be assigned. `setExpression` evaluates `(expression) = (value)`.

`exceptionInfo` answer:

```json
{"exceptionId":"TypeError","description":"x is not a function",
 "breakMode":"always"|"unhandled",
 "details":{"typeName":"..","message":"..","stackTrace":".."}}
```

`exceptionId` is `none` when no exception stop happened.

### 6.3 Sources and modules

| command | args | answer |
| --- | --- | --- |
| `modules` | none | `[{name,native}]` for the stopped context; `native` is true for C modules |
| `loadedSources` | none | `[{path,hasContent}]`: scripts/modules whose text was kept (`hasContent` true), plus non-native modules whose text is unknown (false) |
| `source` | `{path}` | `{content}` or `{error}` when not kept. File names starting with `<` (eval'd code) are never kept |

### 6.4 Targets, locations, threads

| command | args | answer |
| --- | --- | --- |
| `stepInTargets` | `{frameId}` | `[{id,line,label}]`, one per call op on the frame's current line. `id` is the bytecode offset, pass it as `targetId` to `stepIn` |
| `breakpointLocations` | `{path,line,endLine?}` | `[{line}]`: lines in the range that have code, from the functions known for that file (frames, modules and their nested functions). Code of a finished top level script is not known, so the answer can be empty |
| `threads` | none | `[{id,name,stopped}]`, one per JSContext. The runtime has one stack, so only the stopped context has frames |

## 7. Not implemented in the engine

- `gotoTargets` / `goto`: the interpreter keeps the pc in a local and the stack depth at a jump
  target is not known at run time; a jump could corrupt the stack.
- `restartFrame`: would need unwinding the C stack of nested calls.
- `disassemble`, instruction breakpoints, `readMemory` / `writeMemory`, data breakpoints.
- `module` and `loadedSource` events: clients re-request the lists.

## 8. Example session

`>` client to engine, `<` engine to client, framing omitted. The process was started with
`QUICKJS_DEBUG_LISTEN_ADDRESS=127.0.0.1:9229`:

```
< {"type":"event","event":{"type":"StoppedEvent","reason":"entry","thread":94...}}
> {"type":"breakpoints","breakpoints":{"path":"/w/t.js","breakpoints":[{"line":3,"condition":"i==2"}]}}
> {"type":"request","request":{"request_seq":1,"command":"continue"}}
< {"type":"response","request_seq":1}
< {"type":"event","event":{"type":"StoppedEvent","reason":"breakpoint","thread":94...}}
> {"type":"request","request":{"request_seq":2,"command":"stackTrace"}}
< {"type":"response","request_seq":2,"body":[{"id":0,"name":"f","filename":"/w/t.js","line":3}]}
> {"type":"request","request":{"request_seq":3,"command":"evaluate","args":{"frameId":0,"expression":"i"}}}
< {"type":"response","request_seq":3,"body":{"result":"2","type":"integer","variablesReference":0}}
```

## 9. DAP adapter mapping (`vscode-dap.js`)

| DAP | engine |
| --- | --- |
| `setBreakpoints` | `breakpoints` message per file; `condition`, `hitCondition` passed through; log points handled in the adapter |
| `setFunctionBreakpoints` | `functionBreakpoints` message, answered `verified:true` |
| `setExceptionBreakpoints` | `stopOnException`; filter `exceptions` = all, filter `uncaught` = `uncaughtOnly`; `exceptionOptions` break modes `never\|always\|unhandled\|userUnhandled` map onto the same two flags |
| `exceptionInfo` | `exceptionInfo` request |
| `threads` | `threads` request; `ThreadEvent` forwarded as DAP `thread` events |
| `stackTrace`, `scopes`, `variables`, `evaluate`, `completions` | the requests of the same name |
| `setVariable`, `setExpression` | the requests of the same name |
| `source`, `loadedSources`, `modules` | the requests of the same name |
| `stepInTargets`, `stepIn` (`targetId`) | `stepInTargets`, `stepIn` with `targetId` |
| `breakpointLocations` | `breakpointLocations`; an empty or failed answer falls back to the requested line |
| `continue`, `next`, `stepIn`, `stepOut`, `pause` | the requests of the same name |
| `restart` | adapter only (launch mode): kill, relaunch, replay line, function and exception breakpoints; attach modes answer an error |
| `output` events | adapter only: stdout/stderr of the spawned debuggee |
| `attach` with a pid | adapter only: send the signal, read the port from the process, connect |

Capabilities advertised by `initialize`: `supportsConfigurationDoneRequest`,
`supportsConditionalBreakpoints`, `supportsHitConditionalBreakpoints`, `supportsLogPoints`,
`supportsFunctionBreakpoints`, `supportsExceptionInfoRequest`, `supportsExceptionOptionsRequest`,
`supportsStepInTargetsRequest`, `supportsBreakpointLocationsRequest`, `supportsSetVariable`,
`supportsSetExpression`, `supportsLoadedSourcesRequest`, `supportsModulesRequest`,
`supportsRestartRequest`, `supportsCompletionsRequest`, `supportsEvaluateForHovers`,
`supportsTerminateRequest`.
