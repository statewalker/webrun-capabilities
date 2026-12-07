// The parent Worker of the container tests: the same module runs on workerd and on cellb. Each
// request describes one scenario (files, a refused path, a layer, a command, limits); the answer
// holds the run's result, the files afterwards and the calls the capability received.
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import {
  createLightContainer,
  type FilesCapability,
  PYTHON_WORKERS,
  type WorkerLoader,
} from "../../src/index.js";
import python from "./python.wasm";
import quickjs from "./quickjs.wasm";

export interface Scenario {
  files?: Record<string, string>;
  denied?: string[];
  root?: string;
  layer?: Record<string, string>;
  argv?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  limits?: { cpuMs?: number; timeoutMs?: number };
  inspect?: boolean;
  /** The engines the container gets (default both). */
  engines?: ("python" | "quickjs")[];
  /** `python-workers`: the runtime's own Python (workerd) in place of CPython for WASI. */
  python?: "python-workers";
  /** Reads of this path wait `ms` first (a slow capability). */
  slow?: { path: string; ms: number };
  /** Milliseconds to wait after the first command, before the container is destroyed. */
  settleMs?: number;
  /** A command run at the same time as the first, on the same container. */
  alongside?: string[];
  /** A second command after the first (on the same container, restarted if it was ended). */
  afterwards?: string[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function store(files: Record<string, string> = {}): Promise<MemFilesApi> {
  const api = new MemFilesApi();
  for (const [path, text] of Object.entries(files)) await api.write(path, [encoder.encode(text)]);
  return api;
}

/** The capability's gate: refuses the denied paths, records every call. */
function gate(
  api: MemFilesApi,
  denied: string[],
  calls: string[],
  slow?: Scenario["slow"],
): FilesCapability {
  const check = (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    if (denied.includes(path))
      throw Object.assign(new Error(`EACCES: may not touch '${path}'`), { code: "EACCES" });
  };
  return {
    read(path, options) {
      return (async function* () {
        check("read", path);
        if (slow && path === slow.path) await sleep(slow.ms);
        yield* api.read(path, options);
      })();
    },
    async write(path, content) {
      check("write", path);
      return api.write(path, content);
    },
    async mkdir(path) {
      check("mkdir", path);
      return api.mkdir(path);
    },
    list(path, options) {
      return (async function* () {
        check("list", path);
        yield* api.list(path, options);
      })();
    },
    async stats(path) {
      check("stats", path);
      return api.stats(path);
    },
    async remove(path) {
      check("remove", path);
      return api.remove(path);
    },
    async move(source, target) {
      check("move", source);
      check("move", target);
      return api.move(source, target);
    },
  };
}

async function snapshot(api: MemFilesApi): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for await (const entry of api.list("/", { recursive: true })) {
    if (entry.kind !== "file") continue;
    const chunks: Uint8Array[] = [];
    for await (const chunk of api.read(entry.path)) chunks.push(chunk);
    out[entry.path] = decoder.decode(
      chunks.length === 1 ? chunks[0] : new Uint8Array(chunks.flatMap((c) => [...c])),
    );
  }
  return out;
}

export default {
  async fetch(request: Request, env: { LOADER: WorkerLoader }): Promise<Response> {
    const scenario = (await request.json()) as Scenario;
    const main = await store(scenario.files);
    const calls: string[] = [];
    const mounts = [
      {
        path: "/",
        files: gate(main, scenario.denied ?? [], calls, scenario.slow),
        ...(scenario.root ? { root: scenario.root } : {}),
      },
    ];
    const layer = scenario.layer ? await store(scenario.layer) : undefined;
    if (layer) {
      mounts.push({
        path: "/layers/lib",
        files: layer,
        readOnly: true,
      } as never);
    }
    const container = createLightContainer({
      loader: env.LOADER,
      engine: Object.fromEntries(
        Object.entries({
          python: scenario.python === "python-workers" ? PYTHON_WORKERS : python,
          quickjs,
        }).filter(([name]) => (scenario.engines ?? ["python", "quickjs"]).includes(name as never)),
      ),
      capabilities: { files: mounts },
      ...(scenario.cwd ? { cwd: scenario.cwd } : {}),
      ...(scenario.env ? { env: scenario.env } : {}),
      ...(scenario.limits ? { limits: scenario.limits } : {}),
    });
    const out: Record<string, unknown> = {};
    try {
      await container.start();
      if (scenario.inspect) out.report = await container.inspect();
      if (scenario.argv) {
        const first = container.exec(scenario.argv, {
          ...(scenario.stdin ? { stdin: encoder.encode(scenario.stdin) } : {}),
        });
        if (scenario.alongside) out.alongside = await container.exec(scenario.alongside);
        out.result = await first;
        out.runningAfter = container.running;
        if (scenario.settleMs) await sleep(scenario.settleMs);
      }
      if (scenario.afterwards) {
        if (!container.running) await container.start();
        out.afterwards = await container.exec(scenario.afterwards);
      }
    } catch (error) {
      out.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    } finally {
      await container.destroy();
    }
    out.files = await snapshot(main);
    if (layer) out.layerFiles = await snapshot(layer);
    out.calls = calls;
    return Response.json(out);
  },
};
