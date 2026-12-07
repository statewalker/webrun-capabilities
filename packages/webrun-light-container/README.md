# @statewalker/webrun-light-container

Run one `python` (CPython for WASI) or `node`-style (QuickJS) script with only the capabilities its
caller passes: files, fetch, RPC. Nothing is ambient: no host file system, network, bindings or
globals the caller didn't give. The package holds mechanisms and confinement only, never policy;
the policy lives in the capability objects the caller passes (statewalker/statewalker-root#417).

## Files: one operation, one capability call

```ts
import { runPython } from "@statewalker/webrun-light-container";

const run = await runPython({
  module: pythonWasm,                    // a compiled CPython for WASI, supplied by the caller
  args: ["python", "-c", "print(open('data.txt').read())"],
  mounts: [
    { path: "/", files: projectFiles },  // any FilesApi
    { path: "/layers/lib", files: libFiles, readOnly: true },
  ],
  cwd: "/",
});
// run.exitCode, run.stdout, run.stderr, run.writeBackErrors
```

The guest sees only its mounts. Every file operation goes to the capability:

- **Per operation** where the runtime has JSPI (workerd, Node 24 with
  `--experimental-wasm-jspi`): the WASI imports suspend on each FilesApi call, so the capability
  decides each `open`, `read`, `stat`, `readdir`, `mkdir`, `unlink` and `rename` when it happens.
  A file opened for writing is written back in one call when it is closed.
- **Copy-in** where it doesn't (Node 22): the mounts are read through the capability before the
  run and the guest's changes are replayed through it afterwards, in order. Changes refused on
  write-back are listed in `writeBackErrors`.

A refusal from the capability (an error whose `code` is `EACCES`) reaches Python as
`PermissionError`. A read-only mount (a layer) refuses every change with `EROFS`.

The engine is the caller's: this package ships no wasm. `runWasi` runs any WASI preview 1
program; `runPython` adds the working directory, which CPython's libc keeps itself (a read-only
`sitecustomize` bootstrap on `PYTHONPATH`, skipped under `-S` or `-I`).

The file capability is declared structurally (`FilesCapability`, the part of `FilesApi` used), so
the package depends on no other statewalker package.

## Node-style scripts in QuickJS

```ts
import { runQuickJs } from "@statewalker/webrun-light-container";
import { newVariant } from "quickjs-emscripten-core";
import asyncify from "@jitl/quickjs-wasmfile-release-asyncify";

const engine = newVariant(asyncify, { wasmModule: quickjsWasm }); // compiled once, by the caller
const run = await runQuickJs({
  engine,
  args: ["node", "main.js", "--flag"],   // or ["node", "-e", code]
  mounts: [{ path: "/", files: projectFiles }],
  cwd: "/",
  timeoutMs: 5_000,
});
// run.exitCode, run.stdout, run.stderr, run.writeBackErrors, run.timedOut
```

The guest gets `require` (`fs`, `fs/promises`, `path`, `buffer`, `timers`, `util`, and relative
or absolute `.js`/`.json` files), `process`, `console`, timers, a small `Buffer` (utf8 only),
`TextEncoder` and `TextDecoder`. Nothing else: no network, no other built-in modules.

Files are reached per operation on every runtime, without JSPI: QuickJS's asyncify build
suspends the interpreter while a host function waits on the capability, in synchronous calls
(`readFileSync`) and in promise jobs alike. `files: "copy"` copies in and writes back instead. A
refusal is Node's `EACCES` error (`EACCES: permission denied, open '/secret.txt'`), a layer's
`EROFS`.

Each run instantiates the engine afresh and drops it at the end. `timeoutMs` interrupts a
runaway script (exit code 124); `memoryBytes` caps its heap; the interpreter's stack is
bounded (256 KiB: deep recursion is the guest's `InternalError: stack overflow`, or ends the
run with exit 1 when it exhausts the host's own stack first);
`process.exit` can't be caught. `timeoutMs` is checked between bytecode steps, so long work
inside one built-in (a huge `JSON.stringify`) can overrun it when `runQuickJs` is called directly.
For a hard stop, run the script through `createLightContainer` (below): the parent ends the
isolate at `timeoutMs` from outside on cellb, and `cpuMs` does on Cloudflare.
Known limit: a promise rejected with no handler is not reported (QuickJS's rejection tracker isn't
exposed), so an `async` entry point should catch its own errors.

## The runtime's own Python on workerd

```ts
import { createLightContainer, PYTHON_WORKERS } from "@statewalker/webrun-light-container";

const container = createLightContainer({
  loader: env.LOADER,
  engine: { python: PYTHON_WORKERS },   // workerd's Python Workers: no wasm from the caller
  capabilities: { files: [{ path: "/", files: projectFiles }] },
  cwd: "/project",
});
```

`engine.python = PYTHON_WORKERS` runs `python` on the runtime's own Python (Pyodide, workerd's
Python Workers) instead of the caller's CPython for WASI, for runtimes that bring one: workerd and
Cloudflare. The deployment ships no interpreter; workerd downloads its Pyodide bundle once
(`--pyodide-bundle-disk-cache-dir` keeps it). cellb's Worker Loader runs no Python modules.

The isolate gets the same capabilities and nothing else (no bindings, `globalOutbound: null`).
Files are reached per operation: the guest replaces `open`, `io.open` and the `os` file functions
(`stat`, `listdir`, `scandir`, `mkdir`, `remove`, `rename`, `chdir`, ...) for the run, and each
call waits on the capability through `run_sync` (JSPI). A file opened for writing is written back
in one call when it is closed. Modules on `sys.path` entries under a mount are imported through the
files too. A refusal (`EACCES`) is `PermissionError`, a read-only mount's `EROFS` an `OSError`.

That routing runs inside the script's interpreter, so it is no boundary: a script can reach the
raw mount wires. The parent is the boundary: it roots each wire at the mount's `root` and refuses
every change to a read-only mount with `EROFS` before the call reaches the capability, whatever
the guest does.

Known limits: only those functions are routed (no file descriptors from `os.open`, no symlinks,
no `os.walk` past `scandir`'s view), and the interpreter keeps its own modules where Pyodide
keeps them. The interpreter is one per container: a container's commands run one at a time, and a
run can leave changes in the interpreter (a patched module, an import hook) that the container's
later runs inherit, with their stdin and env. Runs that must not trust each other get a container
each. The guest is `guest/python-workers.py`.

## A container in Worker Loader isolates

```ts
import { createLightContainer } from "@statewalker/webrun-light-container";
import python from "./python.wasm";   // CPython for WASI
import quickjs from "./quickjs.wasm"; // @jitl/quickjs-wasmfile-release-asyncify@0.32's /wasm

const container = createLightContainer({
  loader: env.LOADER,                       // a Worker Loader binding
  engine: { python, quickjs },          // the caller's bytes; either one is enough
  capabilities: {
    files: [
      { path: "/", files: projectFiles },   // the caller's capability decides each operation
      { path: "/layers/lib", files: libFiles, readOnly: true },
    ],
    // fetch: env.EGRESS,                    // absent: the isolate has no network
  },
  cwd: "/",
  env: { LANG: "C.UTF-8" },
  limits: { timeoutMs: 10_000, cpuMs: 1_000 },
});
await container.start();
const run = await container.exec(["python", "-c", "print(open('/in.txt').read())"]);
const js = await container.exec(["node", "-e", "console.log(require('fs').readFileSync('/in.txt', 'utf8'))"]);
// run.exitCode, run.stdout, run.stderr, run.writeBackErrors, run.timedOut, run.wallMs
await container.destroy();
```

`python` and `python3` commands run on CPython, `node` commands on QuickJS (the `require`,
`process` and `fs` of the QuickJS section above), each engine in an isolate of its own. The
QuickJS guest carries the glue of one build, so `engine.quickjs` must be that build's wasm.

Each isolate gets exactly what the options name: its `env` is empty (no bindings), its global
`fetch` goes to `capabilities.fetch` or nowhere (`globalOutbound: null`), and its files are the
caller's capabilities, called back per operation over Worker RPC. A refusal from a capability
reaches the script as `PermissionError` (`EACCES`), a write to a read-only layer as `EROFS`.
`inspect()` reports what the isolates themselves can reach (its env keys, whether a fetch goes out),
for audits.

Limits:

- `cpuMs` is passed to the Worker Loader. Cloudflare enforces it; workerd and cellb accept and
  ignore it.
- `timeoutMs` is the parent's stop where the isolate runs on its own thread (cellb): past it the
  run is abandoned, the isolate ended (exit code 124, `timedOut`), and the next `start()` loads a
  fresh one. On Cloudflare `cpuMs` is what ends a busy script. Whatever the runtime, a run's file
  capabilities are revoked when it ends or times out: a guest that outlives its run gets `EACCES`
  and changes nothing. **workerd runs a loaded isolate on its parent's thread**, so a
  guest busy loop there blocks the parent's timer too: on workerd nothing stops a runaway script.
  QuickJS stops itself at `timeoutMs` from inside the isolate (exit code 124), so a `node` busy
  loop ends on workerd too, but only between bytecode steps: long work inside one built-in (a huge
  `JSON.stringify`) overruns it there. Don't run untrusted scripts of either engine on workerd
  alone. On Cloudflare, where the clock stands still while a script computes, `cpuMs` is what ends
  them.
- `wallMs` is wall-clock time measured by the parent, not CPU time: no runtime reports an
  isolate's CPU time to its parent (workerd's tail events carry `cpuTime: 0`).
- `maxFileBytes` caps one file the guest writes (default 256 MiB).

The guest Worker is bundled from `guest/` into `src/container/guest-python.generated.ts` by
`scripts/build-guest.mjs`, which `build`, `test` and both typechecks run first. The tests run the
same parent Worker on cellb (Node) and workerd.
