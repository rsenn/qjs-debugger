/**
 * vscode-dap.js — DAPAdapter: translates the quickjs wire protocol to the
 * VS Code Debug Adapter Protocol (DAP) and back.
 *
 * Per protocol.md, most DAP requests (evaluate, stackTrace, scopes,
 * variables, continue, pause, next, stepIn, stepOut) are already
 * DAP-shaped on the wire — the engine speaks them natively. This module
 * only bridges the parts that differ: the request/response/event
 * envelope (DAP's flat {seq, type, command, arguments} vs the wire's
 * {type, request:{request_seq, command, args}}), commands the engine
 * doesn't have (initialize, launch/attach, threads, completions,
 * setBreakpoints/setExceptionBreakpoints), and event shape (scopes'
 * `reference` -> DAP's `variablesReference`, stackTrace's bare array of
 * {id,name,filename,line} -> `{stackFrames: [{..., source}], totalFrames}`).
 *
 * Transport-agnostic: consumes/produces plain DAP JSON objects, no
 * Content-Length framing, no stdio, no process spawning. Wire it up to
 * whatever carries DAP messages (vscode-debugadapter's stdio loop, a
 * socket, a test harness) by injecting `send` and calling `dispatch()`
 * for each inbound DAP request — the same send/dispatch shape used by
 * DebugSession (session.js) for the wire side.
 *
 * One DAPAdapter == one DebugSession == one JSContext ("thread" in DAP
 * terms). Multiplexing several JSContexts into one DAP session (see
 * protocol.md, "Debugging Multiple JSContexts") is a policy question for
 * whoever owns several DAPAdapter instances — it does not belong here.
 */

export class DAPAdapter {
  #session;
  #send;
  #seq = 0;
  #threadId;
  #logpoints = new Map(); /* path -> Map(line -> logMessage) */
  #resuming = 0; /* resume requests (continue/next/...) whose response has not been sent yet */
  #deferred = []; /* execution-state events held back until then */
  #holding = false;
  #threadIds = new Map(); /* engine context id -> small DAP thread id */
  #engineIds = new Map(); /* ...and back */
  #functions = new Map(); /* 'file\0function\0line' -> { id, filename, function, line, frame } for instruction addresses */
  #functionById = new Map();
  #instructionBreakpoints = [];
  #restarting = false; /* the old session is being torn down on purpose */
  #stoppedThread; /* engine id of the context of the last stop */
  /* what the client set, replayed into the new engine on restart */
  #lineBreakpoints = new Map(); /* path -> [breakpoint] */
  #functionBreakpoints = [];
  #exceptions = [false, false]; /* [stopOnException, uncaughtOnly] */
  #refByPath = new Map(); /* path -> sourceReference, for sources that are not files on disk */
  #pathByRef = new Map(); /* the response went out, the held events follow after `holdDelay` */

  /** schedule a function after a short delay (ms); injected, the default runs it at once */
  defer = (fn, ms) => fn();
  holdDelay = 30;
  /** whether a source path is a file the client can open itself (else it gets a sourceReference); injected */
  fileExists = path => true;

  /** Optional hooks; assign to handle launch/attach/configurationDone/disconnect/terminate. */
  onLaunch = async () => {};
  onAttach = async () => {};
  onConfigurationDone = async () => {};
  onDisconnect = async () => {};
  onTerminate = async () => {};
  /** relaunch the debuggee and attachSession() the new session; throw when the mode cannot restart */
  onRestart = async () => {
    throw new Error('restart is only supported for launched programs');
  };

  /**
   * @param send      (dapMsg) => void — deliver one DAP message to the client
   * @param threadId  synthetic thread id reported to DAP (default 1)
   *
   * No DebugSession yet at construction time: DAP's 'initialize' request
   * (and its response) always precedes 'launch'/'attach', at which point
   * there is nothing to debug yet. Wire the session up from an onLaunch/
   * onAttach hook via attachSession() once it exists.
   */
  constructor(send, threadId = 1) {
    if(typeof send != 'function') throw new TypeError('DAPAdapter: send function required');
    this.#send = send;
    this.#threadId = threadId;
  }

  /** Wire (or rewire) the DebugSession once the engine connection is up. */
  attachSession(session) {
    this.#session = session;
    this.#stoppedThread = undefined;

    /* both the engine's own 'terminated' message and the connection
       closing (session 'aborted') signal the same thing to DAP — send it
       at most once */
    let terminated = false;
    const sendTerminated = () => {
      if(terminated) return;
      terminated = true;
      this.#stateEvent('terminated', {});
    };

    /* events of a replaced session (restart) must not reach the client */
    const current = fn => (...a) => (this.#session === session && !this.#restarting ? fn(...a) : undefined);

    session.on('thread', current(ev => this.event('thread', { reason: ev.reason == 'new' ? 'started' : 'exited', threadId: this.#thread(ev.thread) })));
    session.on('stopped', current(async ev => {
      if(ev.thread !== undefined) this.#stoppedThread = ev.thread;
      if(ev.reason == 'entry') return;
      if(ev.reason == 'breakpoint' && (await this.#logpointStop())) return;
      this.#stateEvent('stopped', { reason: ev.reason, threadId: this.#thread(ev.thread), description: ev.description, text: ev.text });
    }));
    session.on('terminated', current(sendTerminated));
    session.on('aborted', current(sendTerminated));
    return this;
  }

  /**
   * a breakpoint stop on a logpoint (DAP `logMessage`): the message goes to the client's
   * console with `{expr}` replaced by its value, the program keeps running; returns true
   * when the stop was one (no 'stopped' event then).
   */
  async #logpointStop() {
    if(!this.#logpoints.size) return false;

    try {
      const session = this.#requireSession();
      const top = (await session.stackTrace())[0];
      const message = this.#logpoints.get(top?.filename)?.get(top.line);
      if(message === undefined) return false;

      let output = '';
      for(const part of message.split(/(\{[^{}]+\})/)) {
        if(!/^\{[^{}]+\}$/.test(part)) output += part;
        else
          try {
            const body = await session.evaluate(part.slice(1, -1), top.id ?? 0);
            output += `${body?.result ?? body?.value}`;
          } catch(e) {
            output += `<error: ${e.message}>`;
          }
      }

      this.event('output', { category: 'console', output: output + '\n', source: { path: top.filename }, line: top.line });
      session.continue().catch(() => {});
      return true;
    } catch(e) {
      return false;
    }
  }

  /** small DAP thread id of an engine context id (undefined: the default thread) */
  #thread(engineId) {
    if(engineId === undefined) return this.#threadId;
    let id = this.#threadIds.get(engineId);
    if(!id) {
      id = this.#threadIds.size + 1;
      this.#threadIds.set(engineId, id);
      this.#engineIds.set(id, engineId);
    }
    return id;
  }

  /** address of an instruction: 'f<n>:0x<offset>', n names the function (see #instructionRef) */
  #address(fn, offset) {
    return `f${fn.id}:0x${offset.toString(16)}`;
  }

  /** the function and offset an instruction reference (address or frame pc reference) stands for */
  #instructionRef(ref) {
    let m;
    if((m = /^frame:(\d+):(\d+)$/.exec(ref ?? ''))) return { frame: +m[1], offset: +m[2] };
    if((m = /^f(\d+):0x([0-9a-f]+)$/.exec(ref ?? ''))) {
      const fn = this.#functionById.get(+m[1]);
      if(fn) return { fn, frame: fn.frame, offset: parseInt(m[2], 16) };
    }
    throw new Error(`unknown instruction reference '${ref}'`);
  }

  /** whether a request for `threadId` may use the stopped context: only that one has frames */
  #isStoppedThread(threadId) {
    if(threadId === undefined || this.#stoppedThread === undefined) return true;
    const engineId = this.#engineIds.get(threadId);
    return engineId === this.#stoppedThread; /* an id the engine never reported has no frames either */
  }

  /** DAP Source for an engine path: the path itself, or a sourceReference when the file is not on disk */
  #source(path) {
    if(!path) return undefined;
    const name = path.slice(path.lastIndexOf('/') + 1);
    if(this.fileExists(path)) return { name, path };
    let ref = this.#refByPath.get(path);
    if(!ref) {
      ref = this.#refByPath.size + 1;
      this.#refByPath.set(path, ref);
      this.#pathByRef.set(ref, path);
    }
    return { name, path, sourceReference: ref };
  }

  /** a request whose body may be { error } instead of the result (setVariable, source, ...) */
  async #checked(command, args) {
    const { body } = await this.#requireSession().request(command, args);
    if(body?.error) throw new Error(body.error);
    return body;
  }

  #requireSession() {
    if(!this.#session) throw new Error('DAPAdapter: no active debug session (launch/attach first)');
    return this.#session;
  }

  /* DAP: the response to continue/next/stepIn/stepOut/pause must precede the 'stopped'/'terminated'
     it causes, but the engine reports the stop first. A client that sees 'stopped' and then the
     response of the step that produced it marks the thread running again (stepping then seems to
     hang until Pause). Hold such events back until the in-flight resume request has been answered. */
  #stateEvent(event, body) {
    if(this.#resuming || this.#holding) this.#deferred.push([event, body]);
    else this.event(event, body);
  }

  async #resume(request) {
    this.#resuming++;
    try {
      /* the engine steps by line unless told `instruction`; stepOut has no such variant */
      const { granularity, ...args } = request.arguments ?? {};
      if(granularity == 'instruction' && (request.command == 'next' || request.command == 'stepIn')) args.granularity = granularity;
      await this.#forward(request, args);
    } finally {
      /* ...and a moment longer: a client that gets the response and the stop in one read may
         handle the stop first and then treat the response as "resumed" (Sublime's Debugger package
         then marks the thread running again and flips to its console panel) */
      if(--this.#resuming == 0) {
        this.#holding = true;
        this.defer(() => {
          this.#holding = false;
          for(const [event, body] of this.#deferred.splice(0)) this.event(event, body);
        }, this.holdDelay);
      }
    }
  }

  event(event, body) {
    this.#send({ seq: ++this.#seq, type: 'event', event, body });
  }

  response(request, body) {
    this.#send({ seq: ++this.#seq, type: 'response', request_seq: request.seq, success: true, command: request.command, body });
  }

  errorResponse(request, message) {
    this.#send({ seq: ++this.#seq, type: 'response', request_seq: request.seq, success: false, command: request.command, message });
  }

  /** commands the engine already speaks natively — forward the arguments as-is, body as-is */
  async #forward(request, args) {
    const { body } = await this.#requireSession().request(request.command, args);
    this.response(request, body);
  }

  /** Entry point for every incoming DAP request. */
  async dispatch(request) {
    if(request.type != 'request') return;
    const args = request.arguments ?? {};

    try {
      switch (request.command) {
        case 'initialize':
          this.response(request, {
            supportsEvaluateForHovers: true,
            supportsConfigurationDoneRequest: true,
            supportsLogPoints: true,
            supportsCompletionsRequest: true,
            completionTriggerCharacters: ['.', '['],
            supportsTerminateRequest: true,
            supportsConditionalBreakpoints: true,
            supportsHitConditionalBreakpoints: true,
            supportsFunctionBreakpoints: true,
            supportsExceptionInfoRequest: true,
            supportsExceptionOptionsRequest: true,
            supportsStepInTargetsRequest: true,
            supportsRestartRequest: true,
            supportsBreakpointLocationsRequest: true,
            supportsDisassembleRequest: true,
            supportsInstructionBreakpoints: true,
            supportsReadMemoryRequest: true,
            supportsWriteMemoryRequest: true,
            supportsDataBreakpoints: true,
            supportsSteppingGranularity: true,
            supportsSetVariable: true,
            supportsSetExpression: true,
            supportsLoadedSourcesRequest: true,
            supportsModulesRequest: true,
            exceptionBreakpointFilters: [
              { filter: 'exceptions', label: 'All Exceptions' },
              { filter: 'uncaught', label: 'Uncaught Exceptions' },
            ],
          });
          break;

        /* per the DAP spec 'initialized' follows launch/attach: only then is there a
           session to take breakpoints (clients send them as soon as they see the event) */
        case 'launch':
          await this.onLaunch(args);
          this.event('initialized', {});
          this.response(request, {});
          break;

        case 'attach':
          await this.onAttach(args);
          this.event('initialized', {});
          this.response(request, {});
          break;

        case 'configurationDone':
          this.response(request, {});
          await this.onConfigurationDone(args);
          break;

        case 'disconnect':
          await this.onDisconnect(args);
          this.response(request, {});
          break;

        case 'terminate':
          await this.onTerminate(args);
          this.response(request, {});
          break;

        case 'threads':
        {
          /* every context of the runtime; an older engine has no 'threads' request: one entry */
          let list;
          try {
            list = (await this.#requireSession().request('threads')).body;
          } catch(e) {}
          if(!Array.isArray(list) || !list.length) {
            this.response(request, { threads: [{ id: this.#threadId, name: 'main' }] });
            break;
          }
          for(const t of list) if(t.stopped) this.#stoppedThread = t.id;
          this.response(request, { threads: list.map(t => ({ id: this.#thread(t.id), name: t.name || `context ${this.#thread(t.id)}` })) });
          break;
        }

        case 'setBreakpoints': {
          const path = args.source?.path;
          const breakpoints = (args.breakpoints ?? []).map(b => ({
            line: b.line,
            column: b.column,
            ...(b.condition ? { condition: b.condition } : {}),
            ...(b.hitCondition ? { hitCondition: b.hitCondition } : {}),
          }));
          if(path) {
            const logs = new Map((args.breakpoints ?? []).filter(b => b.logMessage != null).map(b => [b.line, b.logMessage]));
            if(logs.size) this.#logpoints.set(path, logs);
            else this.#logpoints.delete(path);
            if(breakpoints.length) this.#lineBreakpoints.set(path, breakpoints);
            else this.#lineBreakpoints.delete(path);
            await this.#requireSession().breakpoints(path, breakpoints);
          }
          this.response(request, { breakpoints: breakpoints.map(b => ({ line: b.line, column: b.column, verified: true })) });
          break;
        }

        /* the whole list at once; the engine cannot tell if the function is loaded yet, so all verified */
        case 'setFunctionBreakpoints': {
          const breakpoints = (args.breakpoints ?? []).map(b => ({
            name: b.name,
            ...(b.condition ? { condition: b.condition } : {}),
            ...(b.hitCondition ? { hitCondition: b.hitCondition } : {}),
          }));
          this.#functionBreakpoints = breakpoints;
          this.#requireSession().functionBreakpoints(breakpoints);
          this.response(request, { breakpoints: breakpoints.map(() => ({ verified: true })) });
          break;
        }

        case 'setExceptionBreakpoints': {
          /* filters and exceptionOptions both pick a mode; the widest wins: all > uncaught > off */
          const modes = (args.filters ?? []).map(f => (f == 'uncaught' ? 'unhandled' : 'always'));
          for(const o of args.exceptionOptions ?? []) modes.push(o.breakMode);
          const all = modes.includes('always');
          const uncaught = !all && (modes.includes('unhandled') || modes.includes('userUnhandled'));
          this.#exceptions = [all || uncaught, uncaught];
          await this.#requireSession().stopOnException(all || uncaught, uncaught);
          this.response(request, {});
          break;
        }

        case 'setVariable': {
          const body = await this.#checked('setVariable', args);
          this.response(request, { value: body.value, type: body.type, variablesReference: body.variablesReference ?? 0 });
          break;
        }

        case 'setExpression': {
          const body = await this.#checked('setExpression', args);
          this.response(request, { value: body.value, type: body.type, variablesReference: body.variablesReference ?? 0 });
          break;
        }

        case 'source': {
          const path = args.source?.path ?? this.#pathByRef.get(args.source?.sourceReference ?? args.sourceReference);
          if(!path) throw new Error('source: unknown source');
          this.response(request, { content: (await this.#checked('source', { path })).content });
          break;
        }

        case 'loadedSources': {
          const list = (await this.#requireSession().request('loadedSources')).body ?? [];
          this.response(request, { sources: list.map(({ path }) => this.#source(path)) });
          break;
        }

        case 'modules': {
          const list = (await this.#requireSession().request('modules')).body ?? [];
          const start = args.startModule ?? 0;
          const count = args.moduleCount || list.length;
          this.response(request, {
            modules: list.slice(start, start + count).map(({ name, native }) => ({ id: name, name, path: name, isUserCode: !native })),
            totalModules: list.length,
          });
          break;
        }

        case 'stepInTargets': {
          const list = (await this.#requireSession().request('stepInTargets', { frameId: args.frameId })).body ?? [];
          this.response(request, { targets: list.map(({ id, label }) => ({ id, label })) });
          break;
        }

        /* a window onto the lines that have code; empty means unknown, so offer the line itself */
        case 'breakpointLocations': {
          const path = args.source?.path;
          let list = [];
          try {
            if(path) list = (await this.#requireSession().breakpointLocations(path, args.line, args.endLine)) ?? [];
          } catch(e) {}
          if(!list.length) list = [{ line: args.line }];
          this.response(request, { breakpoints: list.map(({ line }) => ({ line })) });
          break;
        }

        case 'restart': {
          this.#restarting = true;
          try {
            await this.onRestart(args.arguments ?? {});
          } finally {
            this.#restarting = false;
          }
          const session = this.#requireSession();
          for(const [path, breakpoints] of this.#lineBreakpoints) await session.breakpoints(path, breakpoints);
          if(this.#functionBreakpoints.length) session.functionBreakpoints(this.#functionBreakpoints);
          if(this.#instructionBreakpoints.length) session.sendMessage({ type: 'instructionBreakpoints', breakpoints: this.#instructionBreakpoints });
          if(this.#exceptions[0]) await session.stopOnException(this.#exceptions[0], this.#exceptions[1]);
          this.response(request, {});
          await this.onConfigurationDone({});
          break;
        }

        case 'exceptionInfo': {
          const info = await this.#requireSession().exceptionInfo();
          this.response(request, { exceptionId: info.exceptionId, description: info.description, breakMode: info.breakMode, details: info.details });
          break;
        }

        case 'stackTrace': {
          if(!this.#isStoppedThread(args.threadId)) {
            this.response(request, { stackFrames: [], totalFrames: 0 });
            break;
          }
          const frames = (await this.#requireSession().request('stackTrace', args)).body;
          this.response(request, {
            stackFrames: frames.map(({ id, name, filename, line, column, pc }) => ({
              id,
              name,
              line,
              column: column || 0,
              source: this.#source(filename),
              ...(pc === undefined ? {} : { instructionPointerReference: `frame:${id}:${pc}` }),
            })),
            totalFrames: frames.length,
          });
          break;
        }

        case 'scopes': {
          if(!this.#isStoppedThread(args.threadId)) {
            this.response(request, { scopes: [] });
            break;
          }
          const scopes = (await this.#requireSession().request('scopes', args)).body;
          this.response(request, {
            scopes: scopes.map(({ name, reference, expensive }) => ({ name, variablesReference: reference, expensive: !!expensive })),
          });
          break;
        }

        case 'variables': {
          const variables = (await this.#requireSession().request('variables', args)).body;
          /* DAP memory references are strings */
          this.response(request, { variables: variables.map(v => (v.memoryReference === undefined ? v : { ...v, memoryReference: String(v.memoryReference) })) });
          break;
        }

        case 'readMemory': {
          const body = await this.#checked('readMemory', { memoryReference: +args.memoryReference, offset: args.offset ?? 0, count: args.count });
          this.response(request, { address: `0x${body.offset.toString(16)}`, data: body.data, unreadableBytes: body.unreadableBytes });
          break;
        }

        case 'writeMemory': {
          const body = await this.#checked('writeMemory', { memoryReference: +args.memoryReference, offset: args.offset ?? 0, data: args.data });
          this.response(request, { offset: 0, bytesWritten: body.bytesWritten });
          break;
        }

        case 'dataBreakpointInfo': {
          if(!(args.variablesReference > 0)) {
            this.response(request, { dataId: null, description: 'only properties of objects and the global scope can be watched' });
            break;
          }
          const body = await this.#checked('dataBreakpointInfo', { variablesReference: args.variablesReference, name: args.name });
          this.response(request, { dataId: body.dataId ?? null, description: body.description, accessTypes: body.accessTypes, canPersist: !!body.canPersist });
          break;
        }

        case 'setDataBreakpoints': {
          const breakpoints = (args.breakpoints ?? []).map(b => ({ dataId: b.dataId, ...(b.condition ? { condition: b.condition } : {}), ...(b.hitCondition ? { hitCondition: b.hitCondition } : {}) }));
          const result = (await this.#requireSession().request('setDataBreakpoints', { breakpoints })).body ?? [];
          this.response(request, { breakpoints: breakpoints.map((_, i) => ({ verified: !!result[i]?.verified, ...(result[i]?.message ? { message: result[i].message } : {}) })) });
          break;
        }

        /* a window of the function's instructions around the reference (a frame's pc or an earlier address) */
        case 'disassemble': {
          const ref = this.#instructionRef(args.memoryReference);
          const body = await this.#checked('disassemble', { frameId: ref.frame });
          if(!Array.isArray(body.instructions)) throw new Error('no disassembly for a native frame');

          const key = [body.filename, body.name, body.line].join('\0');
          let fn = this.#functions.get(key);
          if(!fn) {
            fn = { id: this.#functions.size + 1, filename: body.filename, function: body.name, line: body.line };
            this.#functions.set(key, fn);
            this.#functionById.set(fn.id, fn);
          }
          fn.frame = ref.frame;

          const list = body.instructions;
          const anchor = ref.offset + (args.offset ?? 0);
          let at = list.findIndex(i => i.offset >= anchor);
          if(at < 0) at = list.length;
          else if(list[at].offset > anchor && at > 0) at--;
          const start = at + (args.instructionOffset ?? 0);
          const count = args.instructionCount ?? list.length;
          const instructions = [];
          for(let i = start; i < start + count; i++) {
            const ins = list[i];
            instructions.push(
              ins
                ? { address: this.#address(fn, ins.offset), instructionBytes: ins.bytes, instruction: ins.instruction, ...(ins.line ? { line: ins.line } : {}), ...(body.filename ? { location: this.#source(body.filename) } : {}) }
                : { address: '0x0', instruction: '??', presentationHint: 'invalid' },
            );
          }
          this.response(request, { instructions });
          break;
        }

        case 'setInstructionBreakpoints': {
          const records = [];
          const breakpoints = [];
          for(const b of args.breakpoints ?? []) {
            let ref;
            try {
              ref = this.#instructionRef(b.instructionReference);
            } catch(e) {
              breakpoints.push({ verified: false, message: e.message });
              continue;
            }
            if(!ref.fn) {
              breakpoints.push({ verified: false, message: 'set it on an address from a disassembly' });
              continue;
            }
            const offset = ref.offset + (b.offset ?? 0);
            records.push({
              filename: ref.fn.filename,
              function: ref.fn.function,
              line: ref.fn.line,
              offset,
              ...(b.condition ? { condition: b.condition } : {}),
              ...(b.hitCondition ? { hitCondition: b.hitCondition } : {}),
            });
            breakpoints.push({ verified: true, instructionReference: this.#address(ref.fn, offset) });
          }
          this.#instructionBreakpoints = records;
          this.#requireSession().sendMessage({ type: 'instructionBreakpoints', breakpoints: records });
          this.response(request, { breakpoints });
          break;
        }

        case 'completions': {
          const expression = args.text.slice(0, -1);
          if(!expression) {
            this.errorResponse(request, 'no completion available for empty string');
            break;
          }
          const session = this.#requireSession();
          const value = (await session.request('evaluate', { frameId: args.frameId, expression })).body;
          if(!value.variablesReference || value.indexedVariables !== undefined) {
            this.errorResponse(request, 'no completion available');
            break;
          }
          const variables = (await session.request('variables', { variablesReference: value.variablesReference })).body;
          this.response(request, { targets: variables.map(v => ({ label: v.name, type: 'field' })) });
          break;
        }

        /* already DAP-shaped on the wire (see protocol.md) — pure passthrough */
        case 'evaluate':
          if(!this.#isStoppedThread(args.threadId)) throw new Error('thread is not stopped');
          await this.#forward(request, args);
          break;

        case 'continue':
        case 'pause':
        case 'next':
        case 'stepIn':
        case 'stepOut':
          await this.#resume(request);
          break;

        default:
          this.errorResponse(request, `unsupported request '${request.command}'`);
      }
    } catch(e) {
      this.errorResponse(request, e.message);
    }
  }
}

Object.assign(DAPAdapter.prototype, { [Symbol.toStringTag]: 'DAPAdapter' });

//export default DAPAdapter;
