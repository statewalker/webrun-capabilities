# @statewalker/webrun-light-container

Run one `python` (CPython for WASI) or `node`-style (QuickJS) script with only the capabilities its
caller passes: files, fetch, RPC. Nothing is ambient: no host file system, network, bindings or
globals the caller didn't give. The package holds mechanisms and confinement only, never policy;
the policy lives in the capability objects the caller passes (statewalker/statewalker-root#417).

Status: in progress. This first part is the WASI host. The QuickJS runner and the
`ctx.container`-shaped wrapper over a Worker Loader isolate come next.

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
the package depends on no other package.
