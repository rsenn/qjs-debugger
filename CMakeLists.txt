cmake_minimum_required(VERSION 3.9)

project(qjs-debugger VERSION 0.9 LANGUAGES NONE)

# support modules, gui panes and the browser UI live in lib/qjs-debugger
# (the executable in bin/ only holds the main script)
set(QJS_DEBUGGER_LIBDIR lib/qjs-debugger)

# main script: installed executable as bin/qjs-debugger, with a
# bin/qjsm-debugger symlink (the name selects the debuggee interpreter).
# Its relative imports, the gui entry and the browser UI directory are
# rewritten at install time to point into ../lib/qjs-debugger.
install(
  CODE "file(READ \"${CMAKE_CURRENT_SOURCE_DIR}/qjs-debugger.js\" _src)
string(REPLACE \"from './\" \"from '../${QJS_DEBUGGER_LIBDIR}/\" _src \"\${_src}\")
string(REPLACE \"import('./\" \"import('../${QJS_DEBUGGER_LIBDIR}/\" _src \"\${_src}\")
string(REPLACE \"scriptDir = dirname(process.argv[1] ?? '.')\" \"scriptDir = join(dirname(process.argv[1] ?? '.'), '..', '${QJS_DEBUGGER_LIBDIR}')\" _src \"\${_src}\")
file(WRITE \"\$ENV{DESTDIR}${CMAKE_INSTALL_PREFIX}/bin/qjs-debugger\" \"\${_src}\")
file(CHMOD \"\$ENV{DESTDIR}${CMAKE_INSTALL_PREFIX}/bin/qjs-debugger\" PERMISSIONS OWNER_EXECUTE OWNER_WRITE OWNER_READ GROUP_EXECUTE GROUP_READ WORLD_EXECUTE WORLD_READ)
message(\"Installed '\$ENV{DESTDIR}${CMAKE_INSTALL_PREFIX}/bin/qjs-debugger'\")
execute_process(COMMAND ${CMAKE_COMMAND} -E create_symlink qjs-debugger \$ENV{DESTDIR}${CMAKE_INSTALL_PREFIX}/bin/qjsm-debugger)")

# support modules imported by the main script
install(FILES attach.js debugger.js codec.js session.js engine-connection.js transport.js server-adapter.js vscode-dap.js
              connector-lws.js connector-qjsnet.js client.js remote-client.js
        DESTINATION ${QJS_DEBUGGER_LIBDIR})

# library entry: `import { Debugger } from 'qjs-debugger'` resolves through the
# module path (lib/quickjs/qjs-debugger.js re-exports the library module)
install(
  CODE "file(WRITE \"\$ENV{DESTDIR}${CMAKE_INSTALL_PREFIX}/lib/quickjs/qjs-debugger.js\" \"export * from '../qjs-debugger/debugger.js';\\n\")
message(\"Wrote '\$ENV{DESTDIR}${CMAKE_INSTALL_PREFIX}/lib/quickjs/qjs-debugger.js'\")")

# gui mode (loaded dynamically by qjs-debugger -m gui)
install(FILES gui/main.js gui/theme.js gui/widgets.js gui/toolbar.js gui/source-pane.js gui/console-pane.js
              gui/stack-pane.js gui/breakpoints-pane.js gui/vars-pane.js gui/tree-pane.js gui/command-line.js gui/watch-pane.js gui/search-pane.js gui/context-menu.js gui/ignore.js
              gui/outline.js gui/outline-pane.js gui/settings.js gui/match.js gui/type-filter.js
        DESTINATION ${QJS_DEBUGGER_LIBDIR}/gui)

# server mode's browser UI, served statically at path 'examples/browser'
# relative to the library directory
install(FILES examples/browser/index.html examples/browser/ide.js DESTINATION ${QJS_DEBUGGER_LIBDIR}/examples/browser)

# the NanoVG web UI: the gui/ panes in the browser, on qjs-nanovg's wasm build.
# Without that build server mode serves the DOM UI above.
install(FILES web/index.html web/app.js web/remote-debugger.js DESTINATION ${QJS_DEBUGGER_LIBDIR}/web)
install(FILES web/shim/host.js web/shim/glfw.js web/shim/path.js web/shim/fs.js web/shim/os.js web/shim/std.js web/shim/repl.js web/shim/settings.js
        DESTINATION ${QJS_DEBUGGER_LIBDIR}/web/shim)

set(QJS_NANOVG_WEB_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../qjs-nanovg/web" CACHE PATH "qjs-nanovg's web/ directory")
if(EXISTS "${QJS_NANOVG_WEB_DIR}/nanovg-web.wasm")
  install(FILES ${QJS_NANOVG_WEB_DIR}/nanovg.js ${QJS_NANOVG_WEB_DIR}/nanovg-web.js ${QJS_NANOVG_WEB_DIR}/nanovg-web.wasm
          DESTINATION ${QJS_DEBUGGER_LIBDIR}/web/nanovg)
else()
  message(STATUS "no NanoVG web build in ${QJS_NANOVG_WEB_DIR}: server mode will have the DOM UI only")
endif()

# VS Code extension package (qjs-debugger-<version>.vsix), built on demand via
# `cmake --build build/native --target vsix` (or `ninja vsix`). Requires
# `npx`/`@vscode/vsce` to be available; not part of the default build.
find_program(NPX_EXECUTABLE npx)
if(NPX_EXECUTABLE)
  add_custom_target(
    vsix
    COMMAND ${NPX_EXECUTABLE} @vscode/vsce package --out ${CMAKE_CURRENT_BINARY_DIR}/
    WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}
    COMMENT "Packaging qjs-debugger VS Code extension (.vsix)"
    VERBATIM)
else()
  message(STATUS "npx not found: 'vsix' target will not be available")
endif()
