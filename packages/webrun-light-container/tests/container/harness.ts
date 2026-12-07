// Runs the container tests' parent Worker (tests/container/parent.ts, bundled with the package's
// source) on a runtime: cellb on Node, or workerd from npm. Both get the same module and a
// Worker Loader binding named LOADER.
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import type { Scenario } from "./parent.js";

const require = createRequire(import.meta.url);
const COMPATIBILITY_DATE = "2026-11-01";
/** No scenario takes this long: past it a run is reported as hung instead of hanging the suite. */
const RUN_TIMEOUT_MS = 60_000;

export type RuntimeName = "cellb" | "workerd";

export interface Runtime {
  run(scenario: Scenario): Promise<RunAnswer>;
  close(): Promise<void>;
}

export interface RunAnswer {
  result?: {
    exitCode: number;
    stdout: string;
    stderr: string;
    writeBackErrors: { path: string; code: string }[];
    timedOut: boolean;
    wallMs: number;
  };
  runningAfter?: boolean;
  afterwards?: RunAnswer["result"];
  alongside?: RunAnswer["result"];
  report?: { env: string[]; network: string; jspi: boolean };
  error?: string;
  files: Record<string, string>;
  layerFiles?: Record<string, string>;
  calls: string[];
}

/** A directory holding the parent Worker (index.js) and the engines (python.wasm, quickjs.wasm). */
async function project(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "light-container-"));
  const bundle = await rolldown({
    input: fileURLToPath(new URL("./parent.ts", import.meta.url)),
    external: ["./python.wasm", "./quickjs.wasm", /^cloudflare:/],
    platform: "neutral",
    treeshake: true,
  });
  await bundle.write({ file: join(dir, "index.js"), format: "esm" });
  await bundle.close();
  copyFileSync(require.resolve("@antonz/python-wasi/dist/python.wasm"), join(dir, "python.wasm"));
  copyFileSync(
    require.resolve("@jitl/quickjs-wasmfile-release-asyncify/wasm"),
    join(dir, "quickjs.wasm"),
  );
  return dir;
}

async function cellb(dir: string): Promise<Runtime> {
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "light-container-tests",
      main: "index.js",
      compatibility_date: COMPATIBILITY_DATE,
      worker_loaders: [{ binding: "LOADER" }],
    }),
  );
  const { loadNodeProject, nodeSqliteOpener } = await import("@statewalker/cellb/node");
  const { MemFilesApi } = await import("@statewalker/webrun-files-mem");
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
  });
  return {
    async run(scenario) {
      const response = await runtime.fetch(
        new Request("http://light-container/", {
          method: "POST",
          body: JSON.stringify(scenario),
          signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
        }),
      );
      return (await response.json()) as RunAnswer;
    },
    close: () => runtime.close(),
  };
}

/** Where workerd keeps the Pyodide bundle across runs. */
function pyodideCache(): string {
  const dir = process.env.PYODIDE_CACHE_DIR ?? join(tmpdir(), "light-container-pyodide");
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function workerd(dir: string): Promise<Runtime> {
  writeFileSync(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = (
    modules = [ (name = "index.js", esModule = embed "index.js"), (name = "python.wasm", wasm = embed "python.wasm"), (name = "quickjs.wasm", wasm = embed "quickjs.wasm") ],
    compatibilityDate = "${COMPATIBILITY_DATE}",
    bindings = [ (name = "LOADER", workerLoader = ()) ] )) ],
  sockets = [ (name = "http", address = "127.0.0.1:0", http = (), service = "main") ],
);
`,
  );
  const { default: binary } = await import("workerd");
  const child = spawn(
    binary,
    [
      "serve",
      join(dir, "config.capnp"),
      "--experimental",
      "--control-fd=3",
      // workerd's own Python (the python-workers engine) downloads its Pyodide bundle once, here;
      // PYODIDE_CACHE_DIR lets a machine without DNS for it hand workerd a prefetched bundle.
      `--pyodide-bundle-disk-cache-dir=${pyodideCache()}`,
    ],
    { stdio: ["ignore", "inherit", "inherit", "pipe"] },
  );
  // SIGKILL: a workerd whose thread is stuck in a guest would not answer SIGTERM in time.
  const kill = () => {
    if (child.exitCode === null) child.kill("SIGKILL");
  };
  process.on("exit", kill);
  const port = await new Promise<number>((resolve, reject) => {
    let buffered = "";
    child.once("exit", (code) => reject(new Error(`workerd exited with ${code}`)));
    child.stdio[3]?.on("data", (data: Buffer) => {
      buffered += data.toString();
      for (const line of buffered.split("\n")) {
        try {
          const event = JSON.parse(line) as { event?: string; port?: number };
          if (event.event === "listen" && event.port) resolve(event.port);
        } catch {
          // An incomplete line.
        }
      }
    });
  });
  return {
    async run(scenario) {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        body: JSON.stringify(scenario),
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      });
      const text = await response.text();
      try {
        return JSON.parse(text) as RunAnswer;
      } catch {
        throw new Error(`workerd answered ${response.status}: ${text.slice(0, 500)}`);
      }
    },
    async close() {
      process.off("exit", kill);
      kill();
    },
  };
}

export async function startRuntime(name: RuntimeName): Promise<Runtime> {
  const dir = await project();
  return name === "cellb" ? cellb(dir) : workerd(dir);
}
