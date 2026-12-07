// A light container: its engines in Worker Loader isolates, shaped like `ctx.container` (start,
// exec, destroy). Each isolate gets exactly what the caller passes and nothing else: its `env` is
// empty, its global `fetch` goes to the `fetch` capability or nowhere (`globalOutbound: null`),
// and its files are the caller's capabilities, reached per operation over RPC. The engines are the
// caller's bytes. No policy lives here: the capabilities carry it.
import type { Mount } from "../fs/mounts.js";
import { normalisePath } from "../fs/paths.js";
import type { WriteBackError } from "../fs/snapshot-fs.js";
import { PYTHON_WORKER } from "./guest-python.generated.js";
import { PYTHON_WORKERS_GUEST } from "./guest-python-workers.generated.js";
import { QUICKJS_WORKER } from "./guest-quickjs.generated.js";
import type { ExecRequest, IsolateReport } from "./protocol.js";
import { filesToWire, type MountWire } from "./wire.js";

/** The part of a Worker Loader binding (`env.LOADER`) a light container uses. */
export interface WorkerLoader {
  get(id: string, getCode: () => WorkerCode | Promise<WorkerCode>): WorkerStub;
}

export interface WorkerStub {
  getEntrypoint(name?: string): unknown;
  /** cellb's handles end their isolate here; workerd's stubs with `Symbol.dispose`. */
  dispose?(): void;
}

/** The `WorkerCode` a light container hands to the loader. */
export interface WorkerCode {
  compatibilityDate: string;
  mainModule: string;
  modules: Record<
    string,
    string | { wasm: WebAssembly.Module | Uint8Array | ArrayBuffer } | { py: string }
  >;
  compatibilityFlags?: string[];
  env: Record<string, unknown>;
  globalOutbound: unknown;
  limits?: { cpuMs?: number };
}

export interface LightContainerLimits {
  /**
   * CPU time per request, passed to the Worker Loader. Enforced where the runtime enforces it
   * (Cloudflare); workerd and cellb accept and ignore it, so `timeoutMs` is the stop that holds
   * everywhere.
   */
  cpuMs?: number;
  /** Wall-clock limit per `exec`: past it the isolate is abandoned and ended (exit code 124). */
  timeoutMs?: number;
  /** The largest file the guest may write (default 256 MiB). */
  maxFileBytes?: number;
}

export type EngineModule = WebAssembly.Module | Uint8Array | ArrayBuffer;

/**
 * `engine.python`'s other choice: the runtime's own Python (workerd's Python Workers, Pyodide) in
 * place of the caller's CPython for WASI. The runtime brings the interpreter (workerd downloads
 * its Pyodide bundle); the guest reaches files per operation through `run_sync` (JSPI). workerd
 * and Cloudflare only: cellb's Worker Loader runs no Python modules.
 */
export const PYTHON_WORKERS = "python-workers";

export type EngineName = "python" | "quickjs";

/** The engine a command runs on, by its `argv[0]`. */
const ENGINE_OF: Record<string, EngineName> = {
  python: "python",
  python3: "python",
  node: "quickjs",
};

const GUEST: Record<EngineName, string> = { python: PYTHON_WORKER, quickjs: QUICKJS_WORKER };

export interface LightContainerOptions {
  loader: WorkerLoader;
  /**
   * The engines, as the caller's bytes or compiled modules; at least one. `python` is CPython for
   * WASI; `quickjs` is the wasm of `@jitl/quickjs-wasmfile-release-asyncify` 0.32 (its `/wasm`
   * export), the build whose glue the guest carries.
   */
  engine: { python?: EngineModule | typeof PYTHON_WORKERS; quickjs?: EngineModule };
  /** Everything the guest may reach. Nothing else is there. */
  capabilities?: {
    /** File mounts: the first is usually `/`; read-only ones are layers. */
    files?: Mount[];
    /** The isolate's outbound `fetch` (a Fetcher or service stub). Absent: no network. */
    fetch?: unknown;
  };
  cwd?: string;
  env?: Record<string, string>;
  limits?: LightContainerLimits;
  /** The isolate's compatibility date (default 2026-11-01). */
  compatibilityDate?: string;
}

export interface ExecOptions {
  /** Merged over the container's `env`. */
  env?: Record<string, string>;
  cwd?: string;
  stdin?: Uint8Array;
}

export interface ContainerExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  writeBackErrors: WriteBackError[];
  /** Stopped at `limits.timeoutMs`. */
  timedOut: boolean;
  /** Wall-clock milliseconds the parent measured around the run (not CPU time: no runtime reports it). */
  wallMs: number;
}

export interface LightContainer {
  readonly running: boolean;
  /** Loads an isolate per engine. A destroyed container starts fresh ones. */
  start(): Promise<void>;
  /**
   * Runs one command in the isolate of its engine: `["python", …]` (or `python3`) on CPython,
   * `["node", …]` on QuickJS.
   */
  exec(argv: string[], options?: ExecOptions): Promise<ContainerExecResult>;
  /** What the isolates themselves can reach (env bindings, network), merged: for audits and tests. */
  inspect(): Promise<IsolateReport>;
  /** Ends the isolates. */
  destroy(): Promise<void>;
}

interface Guest {
  exec(
    request: ExecRequest,
    mounts: MountWire[],
  ): Promise<Omit<ContainerExecResult, "timedOut" | "wallMs"> & { timedOut?: boolean }>;
  inspect(): Promise<IsolateReport>;
}

const DEFAULT_COMPATIBILITY_DATE = "2026-11-01";

let containers = 0;

export function createLightContainer(options: LightContainerOptions): LightContainer {
  const mounts = options.capabilities?.files ?? [];
  const engines = (Object.keys(GUEST) as EngineName[]).filter(
    (name) => options.engine[name] !== undefined,
  );
  if (engines.length === 0) throw new Error("a light container needs an engine: python or quickjs");
  // One isolate per engine, each set up at start() (the loader builds it on its first call).
  const stubs = new Map<EngineName, WorkerStub>();

  const code = (name: EngineName) => (): WorkerCode =>
    name === "python" && options.engine.python === PYTHON_WORKERS
      ? {
          compatibilityDate: options.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE,
          compatibilityFlags: ["python_workers"],
          mainModule: "main.py",
          modules: { "main.py": { py: PYTHON_WORKERS_GUEST } },
          env: {},
          globalOutbound: options.capabilities?.fetch ?? null,
          ...(options.limits?.cpuMs !== undefined
            ? { limits: { cpuMs: options.limits.cpuMs } }
            : {}),
        }
      : codeOf(name);
  const codeOf = (name: EngineName): WorkerCode => ({
    compatibilityDate: options.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE,
    mainModule: "main.js",
    modules: {
      "main.js": GUEST[name],
      "engine.wasm": { wasm: options.engine[name] as EngineModule },
    },
    env: {},
    globalOutbound: options.capabilities?.fetch ?? null,
    ...(options.limits?.cpuMs !== undefined ? { limits: { cpuMs: options.limits.cpuMs } } : {}),
  });

  const running = () => {
    if (stubs.size === 0) throw new Error("the light container is not running: call start() first");
  };

  const guest = (argv: string[]): Guest => {
    running();
    const command = argv[0] ?? "";
    const name = ENGINE_OF[command.slice(command.lastIndexOf("/") + 1)];
    const stub = name ? stubs.get(name) : undefined;
    if (!stub) {
      throw new Error(
        `no engine for "${command}": python and python3 run on engine.python, node on engine.quickjs`,
      );
    }
    return stub.getEntrypoint() as Guest;
  };

  // The runs whose file wires are live: stopping one revokes them.
  const live = new Set<{ revoked: boolean }>();

  const end = () => {
    const current = [...stubs.values()];
    stubs.clear();
    for (const run of live) run.revoked = true;
    live.clear();
    // workerd's stubs end with `Symbol.dispose` (not in the ES2022 lib this package targets),
    // cellb's handles with `dispose()`.
    const dispose = (Symbol as { dispose?: symbol }).dispose;
    for (const stub of current) {
      try {
        const byDispose = dispose
          ? (stub as unknown as Record<symbol, (() => void) | undefined>)[dispose]
          : undefined;
        if (byDispose) byDispose.call(stub);
        else stub.dispose?.();
      } catch {
        // Already gone.
      }
    }
  };

  const execOnce = async (
    argv: string[],
    execOptions: ExecOptions = {},
  ): Promise<ContainerExecResult> => {
    const entry = guest(argv);
    const request: ExecRequest = {
      argv,
      env: { ...options.env, ...execOptions.env },
      cwd: normalisePath(execOptions.cwd ?? options.cwd ?? "/"),
      ...(execOptions.stdin ? { stdin: execOptions.stdin } : {}),
      ...(options.limits?.maxFileBytes !== undefined
        ? { maxFileBytes: options.limits.maxFileBytes }
        : {}),
      ...(options.limits?.timeoutMs !== undefined ? { timeoutMs: options.limits.timeoutMs } : {}),
    };
    const run = { revoked: false };
    live.add(run);
    const wires: MountWire[] = mounts.map((mount) => ({
      path: mount.path,
      // Rooted and read-only here, in the parent: the guest sees the root as `/`, and its own
      // `readOnly` check only gives the error early.
      files: filesToWire(mount.files, () => run.revoked, {
        ...(mount.root !== undefined ? { root: mount.root } : {}),
        ...(mount.readOnly ? { readOnly: true } : {}),
      }),
      ...(mount.readOnly ? { readOnly: true } : {}),
    }));

    const started = Date.now();
    const running = entry.exec(request, wires);
    const timeoutMs = options.limits?.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await (timeoutMs === undefined
      ? running
      : Promise.race([
          running,
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), timeoutMs);
          }),
        ])
    ).finally(() => {
      clearTimeout(timer);
      // Whatever the outcome, the run's wires die with it.
      run.revoked = true;
      live.delete(run);
    });
    const wallMs = Date.now() - started;

    if (outcome === "timeout") {
      // The isolate may still be running the script: it is ended, not reused.
      running.catch(() => {});
      end();
      return {
        exitCode: 124,
        stdout: "",
        stderr: "",
        writeBackErrors: [],
        timedOut: true,
        wallMs,
      };
    }
    return {
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      writeBackErrors: outcome.writeBackErrors,
      // QuickJS stops itself at the same limit, where the parent's timer may not run (workerd).
      timedOut: outcome.timedOut === true,
      wallMs,
    };
  };

  // workerd's own Python is one interpreter per container, whose globals a run patches while it
  // waits on its files: its runs take turns. The other engines start an instance per run.
  let pythonTurn: Promise<unknown> = Promise.resolve();
  const sharesInterpreter = (argv: string[]) => {
    const command = argv[0] ?? "";
    return (
      options.engine.python === PYTHON_WORKERS &&
      ENGINE_OF[command.slice(command.lastIndexOf("/") + 1)] === "python"
    );
  };

  return {
    get running() {
      return stubs.size > 0;
    },

    async start() {
      if (stubs.size > 0) return;
      // Fresh ids per start: the loader caches by id, and a destroyed container must not get its
      // old isolates back.
      const id = `light-container-${++containers}-${crypto.randomUUID()}`;
      for (const name of engines) stubs.set(name, options.loader.get(`${id}-${name}`, code(name)));
    },

    async exec(argv, execOptions = {}) {
      if (!sharesInterpreter(argv)) return execOnce(argv, execOptions);
      const turn = pythonTurn.then(() => execOnce(argv, execOptions));
      pythonTurn = turn.catch(() => {});
      return turn;
    },

    async inspect() {
      running();
      const reports = await Promise.all(
        [...stubs.values()].map((stub) => (stub.getEntrypoint() as Guest).inspect()),
      );
      return {
        env: [...new Set(reports.flatMap((report) => report.env))],
        network: [...new Set(reports.map((report) => report.network))].join("; "),
        jspi: reports.every((report) => report.jspi),
      };
    },

    async destroy() {
      end();
    },
  };
}
