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
At the next interrupt poll, or at once when the program is idle in its event loop, the engine
opens a listener, prints the line above and blocks until
one client has connected. `qjs-debugger attach <pid>` / `--pid PID` does exactly this: send
the signal, read the port from the process, connect.

Limits of a late attach: functions that are already running when the client attaches keep the
non-debug opcode dispatch, so breakpoints and steps in those frames do not work. A breakpoint
in the top level code of a script that is already running never fires. Functions entered after
the attach are fully debuggable. A late-attached process serves `source` only when
`QUICKJS_DEBUG_KEEP_SOURCE` was set at startup.

### An address that cannot be used

When the engine cannot listen on or connect to its address it prints
`quickjs debugger: cannot listen on|connect to ADDR: reason` and the program runs without a
debugger (the Windows transport still aborts).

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
the socket except at check points between opcodes, at each call from outside of any script (a
timer or other event loop callback) and when a native function returns, at most every 10 ms
(that is how `pause` gets through). So a program that waits for input or sleeps in a loop sees
a request as soon as that call returns. Messages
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
| `entry` | once, on connect, before the program runs; a module with imports starts at its first statement, not at its import line |
| `breakpoint` | a line breakpoint (condition and hit count passed) |
| `function breakpoint` | entry of a function with a function breakpoint |
| `exception` | a throw, depending on `stopOnException` |
| `pause` | answer to the `pause` request |
| `instruction breakpoint` | an instruction breakpoint (5.4) |
| `data breakpoint` | a watched property changed (5.5) |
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

### 5.4 Instruction breakpoints

```json
{"type":"instructionBreakpoints",
 "breakpoints":[{"filename":"/w/t.js","function":"f","line":1,"offset":23,"hitCondition":"2"}]}
```

A breakpoint at a bytecode offset of one function (see `disassemble`). Replaces the whole list.
The engine stops before the instruction at `offset` runs, in the function whose file name, name
and first line match (`disassemble` returns exactly these three); a key that is left out is not
compared. `condition` and `hitCondition` work as for line breakpoints; counters are carried over
by `filename`, `function` and `offset`. Stop reason `instruction breakpoint`. Unlike line
breakpoints these also fire inside the line a `continue` or step started on, so several
instruction breakpoints on one line work.

### 5.5 Data breakpoints

A data breakpoint watches one own property of an object (or one global variable) and stops when
its value changes, is added or is deleted. Setting one takes two requests, `dataBreakpointInfo`
and `setDataBreakpoints` (6.5).

The engine does not hook the property write paths. While a watch is active the per-opcode check
compares the property with a snapshot, which catches every kind of write (including native code)
at the cost of a lookup per opcode, and nothing when no watch is set. So the stop is reported
before the next opcode after the write (usually the next line), not inside the writing
instruction; a value changed and put back between two checks is not seen; only data properties of
ordinary objects and arrays can be watched, not accessors, proxies, typed array elements or lazily
initialized built-in properties; locals of a frame cannot be watched. A watch keeps its object
alive until it is replaced. Stop reason `data breakpoint`.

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
| `next`, `stepIn` with `args.granularity` `"instruction"` | step by one bytecode instruction (see `disassemble` and the `pc` of `stackTrace`). `next` stops before the next instruction of the same frame or a shallower one (calls are stepped over, breakpoints inside them still stop); `stepIn` before the very next instruction in any frame, so it enters a call at its first instruction. Stop reason `step` / `stepIn`. `stepOut` has no instruction variant; with `targetId` the target wins. An instruction that jumps to itself (`while(1);`) is checked once, so its repeats are skipped |
| `pause` | not a resume: answers at once and sends a `StoppedEvent` with reason `pause` |

### 6.2 Stack and variables

| command | args | answer |
| --- | --- | --- |
| `stackTrace` | none | frames `[{id,name,filename,line,pc}]`, top first (`pc` is the bytecode offset being executed, or of the call in progress). Native frames: name `(native)`, no filename |
| `scopes` | `{frameId}` | `[{name,reference,expensive}]`: `Local` (`(frame<<2)+1`), `Closure` (`+2`), `Global` (`+0`, expensive). References below `stackDepth<<2` denote these scopes |
| `variables` | `{variablesReference,filter?,start?,count?}` | `[{name,value,type,variablesReference,indexedVariables?}]`. `type`: `string integer float boolean null undefined object`. An object has a reference > 0; arrays have `indexedVariables` and the value `Array (n)`. Only filter `indexed` (with `start`,`count`) is supported, any other returns all own string and symbol properties. An entry for an ArrayBuffer, SharedArrayBuffer, typed array or DataView also has `memoryReference` (a number, equal to its `variablesReference`). References are valid only until the program resumes |
| `evaluate` | `{frameId,expression}` | `{result,type,variablesReference}`. A thrown exception is returned as the result value, not as an error |
| `setVariable` | `{variablesReference,name,value,frameId?}` | `{value,type,variablesReference}` or `{error}` |
| `setExpression` | `{frameId,expression,value}` | like `setVariable` |
| `exceptionInfo` | none | description of the last exception stop (below) |

`evaluate` sees all names in scope at the stop: the locals of the block the frame is stopped
in and the variables of the enclosing functions, used by the function or not. The latter needs
a debugger at compile time: attached, or asked for by one of the two address variables. Code
compiled before a late attach by signal, and code loaded as bytecode, has only the variables it
uses. The `Closure` scope lists the captured ones too.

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

### 6.5 Low level

| command | args | answer |
| --- | --- | --- |
| `disassemble` | `{frameId}` | the whole function of that frame: `{name,filename,line,current,instructions:[{offset,line,bytes,instruction}]}`. `current` is the offset being executed (frame 0) or of the call in progress, -1 if unknown. `instruction` is the opcode with its operands (jump targets are absolute offsets, atoms, locals, arguments and closure variables are named), `bytes` the first 10 bytes in hex. A native frame answers an object without `name` and instructions |
| `readMemory` | `{memoryReference,offset?,count}` | `{offset,size,data,unreadableBytes}` (`data` base64, `size` the length of the region, `unreadableBytes` the part of `count` beyond its end) or `{error}` (unknown reference, detached buffer) |
| `writeMemory` | `{memoryReference,offset?,data}` | `{bytesWritten}` or `{error}`; a write that does not fit in the region is refused as a whole |
| `dataBreakpointInfo` | `{variablesReference,name}` | `{dataId,description,accessTypes:["write"],canPersist:false}`, or `dataId:null` with a `description` of the reason. `variablesReference` is the Global scope or an object reference. The `dataId` (a string) is valid until the program resumes, unless `setDataBreakpoints` made it active |
| `setDataBreakpoints` | `{breakpoints:[{dataId,condition?,hitCondition?}]}` | `[{verified,message?}]`, one per entry. Replaces the active set. Active ids keep their `dataId` across resumes, so a client adds a watch by sending the old ids and the new one |

Memory references denote the bytes of the buffer, the viewed range of a typed array or the
range of a DataView, and are valid only until the program resumes.

## 7. Not implemented in the engine

- `gotoTargets` / `goto`: the interpreter keeps the pc in a local and the stack depth at a jump
  target is not known at run time; a jump could corrupt the stack.
- `restartFrame`: would need unwinding the C stack of nested calls.
- watching frame locals: data breakpoints need an object to look at.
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
| `disassemble` | `disassemble` for the frame behind the reference, cut to `instructionOffset`/`instructionCount` (padded with `invalid` entries). A frame carries `instructionPointerReference` `frame:<id>:<pc>`; an instruction address is `f<n>:0x<offset>`, `n` naming the function (file, name, first line) |
| `setInstructionBreakpoints` | `instructionBreakpoints` message; the reference must be an address from a disassembly |
| `readMemory`, `writeMemory` | the requests of the same name; `memoryReference` is a string on the DAP side, data is base64 on both |
| `dataBreakpointInfo`, `setDataBreakpoints` | the requests of the same name |
| `restart` | adapter only (launch mode): kill, relaunch, replay line, function and exception breakpoints; attach modes answer an error |
| `output` events | adapter only: stdout/stderr of the spawned debuggee |
| `attach` with a pid | adapter only: send the signal, read the port from the process, connect |

Capabilities advertised by `initialize`: `supportsConfigurationDoneRequest`,
`supportsConditionalBreakpoints`, `supportsHitConditionalBreakpoints`, `supportsLogPoints`,
`supportsFunctionBreakpoints`, `supportsExceptionInfoRequest`, `supportsExceptionOptionsRequest`,
`supportsStepInTargetsRequest`, `supportsBreakpointLocationsRequest`, `supportsSetVariable`,
`supportsSetExpression`, `supportsLoadedSourcesRequest`, `supportsModulesRequest`,
`supportsRestartRequest`, `supportsCompletionsRequest`, `supportsEvaluateForHovers`,
`supportsTerminateRequest`, `supportsDisassembleRequest`, `supportsInstructionBreakpoints`, `supportsSteppingGranularity`,
`supportsReadMemoryRequest`, `supportsWriteMemoryRequest`, `supportsDataBreakpoints`.
