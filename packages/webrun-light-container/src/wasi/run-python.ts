// CPython for WASI on `runWasi`. The one thing it adds is the working directory: wasi-libc keeps
// its own, starting at `/`, and resolves relative paths against it, so the host can't set it from
// outside. A `sitecustomize` module the host provides (read-only, on `PYTHONPATH`) moves the
// interpreter to `cwd` while it starts, before the script, `-c` code or `-m` module is located.
// Under `-S` or `-I` Python skips it, and the working directory stays `/`.
import { type RunWasiOptions, runWasi, type WasiRunResult } from "./run-wasi.js";

/** Where the host's bootstrap files appear in the guest. */
export const PYTHON_BOOTSTRAP_PATH = "/.light-container/python";

const SITECUSTOMIZE = `import os as _os
_cwd = _os.environ.get("LIGHT_CONTAINER_CWD")
if _cwd:
    _os.chdir(_cwd)
del _os, _cwd
`;

export type RunPythonOptions = RunWasiOptions;

/** Runs CPython for WASI; `args` is the full argv (`["python", "-c", "…"]`). */
export async function runPython(options: RunPythonOptions): Promise<WasiRunResult> {
  const env = { ...options.env };
  env.PYTHONPATH = env.PYTHONPATH
    ? `${PYTHON_BOOTSTRAP_PATH}:${env.PYTHONPATH}`
    : PYTHON_BOOTSTRAP_PATH;
  if (options.cwd) env.LIGHT_CONTAINER_CWD = options.cwd;
  return runWasi({
    ...options,
    env,
    hostFiles: [
      ...(options.hostFiles ?? []),
      { path: PYTHON_BOOTSTRAP_PATH, files: { "sitecustomize.py": SITECUSTOMIZE } },
    ],
  });
}
