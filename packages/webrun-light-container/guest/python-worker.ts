// The worker a light container runs in its Worker Loader isolate, for the CPython engine. It is
// bundled into a string (scripts/build-guest.mjs) that the parent hands to the loader with the
// engine (`engine.wasm`, the caller's bytes). It holds no capability of its own: each `exec` gets
// the mounts' files as functions that call back into the parent, and its `env` is empty.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { ExecRequest, IsolateReport } from "../src/container/protocol.js";
import { filesFromWire, type MountWire } from "../src/container/wire.js";
import { runPython } from "../src/wasi/run-python.js";
import engine from "./engine.wasm";

export default class LightContainerGuest extends WorkerEntrypoint {
  async exec(request: ExecRequest, mounts: MountWire[]) {
    return runPython({
      module: engine,
      args: request.argv,
      env: request.env,
      cwd: request.cwd,
      ...(request.stdin ? { stdin: request.stdin } : {}),
      ...(request.maxFileBytes !== undefined ? { maxFileBytes: request.maxFileBytes } : {}),
      mounts: mounts.map((mount) => ({
        path: mount.path,
        files: filesFromWire(mount.files),
        ...(mount.root !== undefined ? { root: mount.root } : {}),
        ...(mount.readOnly ? { readOnly: true } : {}),
      })),
    });
  }

  /** What the isolate itself can reach: its env bindings, and the network. */
  async inspect(): Promise<IsolateReport> {
    let network: string;
    try {
      const response = await fetch("http://light-container.invalid/");
      network = `reached (${response.status})`;
    } catch (error) {
      network = `refused: ${error instanceof Error ? error.message : String(error)}`;
    }
    return {
      env: Object.keys((this as unknown as { env?: object }).env ?? {}),
      network,
      jspi: typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function",
    };
  }
}
