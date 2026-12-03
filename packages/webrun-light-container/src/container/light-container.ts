// A light container: one engine in a Worker Loader isolate, shaped like `ctx.container` (start,
// exec, destroy). The isolate gets exactly what the caller passes and nothing else: its `env` is
// empty, its global `fetch` goes to the `fetch` capability or nowhere (`globalOutbound: null`),
// and its files are the caller's capabilities, reached per operation over RPC. The engine is the
// caller's bytes. No policy lives here: the capabilities carry it.
import type { Mount } from "../fs/mounts.js";
import { normalisePath } from "../fs/paths.js";
import type { WriteBackError } from "../fs/snapshot-fs.js";
import { PYTHON_WORKER } from "./guest-python.generated.js";
import type { ExecRequest, IsolateReport } from "./protocol.js";
import { filesToWire, type MountWire } from "./wire.js";

/** The part of a Worker Loader binding (`env.LOADER`) a light container uses. */
export interface WorkerLoader {
  get(id: string, getCode: () => WorkerCode | Promise<WorkerCode>): WorkerStub;
}

export interface WorkerStub {
  getEntrypoint(name?: string): unknown;
}

/** The `WorkerCode` a light container hands to the loader. */
export interface WorkerCode {
  compatibilityDate: string;
  mainModule: string;
  modules: Record<string, string | { wasm: WebAssembly.Module | Uint8Array | ArrayBuffer }>;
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

export interface LightContainerOptions {
  loader: WorkerLoader;
  /** The engine, as the caller's bytes or compiled module: CPython for WASI. */
  engine: { python: WebAssembly.Module | Uint8Array | ArrayBuffer };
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
  /** Loads the isolate. A destroyed container starts a fresh one. */
  start(): Promise<void>;
  /** Runs one command (`["python", "-c", "…"]`) in the isolate. */
  exec(argv: string[], options?: ExecOptions): Promise<ContainerExecResult>;
  /** What the isolate itself can reach (env bindings, network): for audits and tests. */
  inspect(): Promise<IsolateReport>;
  /** Ends the isolate. */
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
  const engine = options.engine.python;
  let stub: WorkerStub | undefined;

  const code = (): WorkerCode => ({
    compatibilityDate: options.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE,
    mainModule: "main.js",
    modules: {
      "main.js": PYTHON_WORKER,
      "engine.wasm": { wasm: engine },
    },
    env: {},
    globalOutbound: options.capabilities?.fetch ?? null,
    ...(options.limits?.cpuMs !== undefined ? { limits: { cpuMs: options.limits.cpuMs } } : {}),
  });

  const guest = (): Guest => {
    if (!stub) throw new Error("the light container is not running: call start() first");
    return stub.getEntrypoint() as Guest;
  };

  // The runs whose file wires are live: stopping one revokes them.
  const live = new Set<{ revoked: boolean }>();

  const end = () => {
    const current = stub as
      | (Record<symbol, (() => void) | undefined> & { dispose?: () => void })
      | undefined;
    stub = undefined;
    for (const run of live) run.revoked = true;
    live.clear();
    // workerd's stubs end with `Symbol.dispose` (not in the ES2022 lib this package targets),
    // cellb's handles with `dispose()`.
    const dispose = (Symbol as { dispose?: symbol }).dispose;
    try {
      const byDispose = dispose ? current?.[dispose] : undefined;
      if (byDispose) byDispose.call(current);
      else current?.dispose?.();
    } catch {
      // Already gone.
    }
  };

  return {
    get running() {
      return stub !== undefined;
    },

    async start() {
      if (stub) return;
      // A fresh id per start: the loader caches by id, and a destroyed container must not get
      // its old isolate back.
      const id = `light-container-${++containers}-${crypto.randomUUID()}`;
      stub = options.loader.get(id, code);
    },

    async exec(argv, execOptions = {}) {
      const entry = guest();
      const request: ExecRequest = {
        argv,
        env: { ...options.env, ...execOptions.env },
        cwd: normalisePath(execOptions.cwd ?? options.cwd ?? "/"),
        ...(execOptions.stdin ? { stdin: execOptions.stdin } : {}),
        ...(options.limits?.maxFileBytes !== undefined
          ? { maxFileBytes: options.limits.maxFileBytes }
          : {}),
      };
      const run = { revoked: false };
      live.add(run);
      const wires: MountWire[] = mounts.map((mount) => ({
        path: mount.path,
        files: filesToWire(mount.files, () => run.revoked),
        ...(mount.root !== undefined ? { root: mount.root } : {}),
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
        timedOut: false,
        wallMs,
      };
    },

    inspect() {
      return guest().inspect();
    },

    async destroy() {
      end();
    },
  };
}
