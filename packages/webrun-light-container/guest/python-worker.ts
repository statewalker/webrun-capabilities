// The worker a light container runs in its Worker Loader isolate, for the CPython engine. It is
// bundled into a string (scripts/build-guest.mjs) that the parent hands to the loader with the
// engine (`engine.wasm`, the caller's bytes). It holds no capability of its own: each `exec` gets
// the mounts' files as functions that call back into the parent, and its `env` is empty.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { ExecRequest, IsolateReport } from "../src/container/protocol.js";
import type { MountWire } from "../src/container/wire.js";
import { runPython } from "../src/wasi/run-python.js";
import engine from "./engine.wasm";
import { inspectIsolate } from "./inspect.js";
import { mountsFromWire } from "./mounts.js";

export default class LightContainerGuest extends WorkerEntrypoint {
  async exec(request: ExecRequest, mounts: MountWire[]) {
    return runPython({
      module: engine,
      args: request.argv,
      env: request.env,
      cwd: request.cwd,
      ...(request.stdin ? { stdin: request.stdin } : {}),
      ...(request.maxFileBytes !== undefined ? { maxFileBytes: request.maxFileBytes } : {}),
      mounts: mountsFromWire(mounts),
    });
  }

  inspect(): Promise<IsolateReport> {
    return inspectIsolate((this as unknown as { env?: object }).env);
  }
}
