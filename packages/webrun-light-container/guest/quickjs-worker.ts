// The worker a light container runs in its Worker Loader isolate, for node-style scripts in
// QuickJS. Bundled with quickjs-emscripten's glue for the asyncify release build (workerd flavour)
// into a string (scripts/build-guest.mjs); the parent hands it to the loader with the engine
// (`engine.wasm`: the caller's bytes of that same build). Like the Python guest, it holds no
// capability of its own.

import { WorkerEntrypoint } from "cloudflare:workers";
import variant from "@jitl/quickjs-wasmfile-release-asyncify";
import { newVariant } from "quickjs-emscripten-core";
import type { ExecRequest, IsolateReport } from "../src/container/protocol.js";
import type { MountWire } from "../src/container/wire.js";
import { runQuickJs } from "../src/quickjs/run-quickjs.js";
import engine from "./engine.wasm";
import { inspectIsolate } from "./inspect.js";
import { mountsFromWire } from "./mounts.js";

const quickjs = newVariant(variant, { wasmModule: engine });

export default class LightContainerGuest extends WorkerEntrypoint {
  async exec(request: ExecRequest, mounts: MountWire[]) {
    return runQuickJs({
      engine: quickjs,
      args: request.argv,
      env: request.env,
      cwd: request.cwd,
      ...(request.stdin ? { stdin: request.stdin } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      mounts: mountsFromWire(mounts),
    });
  }

  inspect(): Promise<IsolateReport> {
    return inspectIsolate((this as unknown as { env?: object }).env);
  }
}
