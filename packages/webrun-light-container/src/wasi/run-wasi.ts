// One run of a WASI preview 1 program (`_start`) on the mounts it is given. Files are reached per
// operation through JSPI where the runtime has it, or copied in and written back where it
// doesn't (`files: "auto"` picks; the others insist).
import type { FilesCapability } from "../fs/files-capability.js";
import type { GuestFs } from "../fs/guest-fs.js";
import { LiveFs } from "../fs/live-fs.js";
import { isPromise } from "../fs/maybe.js";
import { MountedFs } from "../fs/mounted-fs.js";
import { normalisePath } from "../fs/paths.js";
import { SnapshotFs, type WriteBackError } from "../fs/snapshot-fs.js";
import { StaticFs } from "../fs/static-fs.js";
import { ASYNC_IMPORTS, WasiExit, WasiHost } from "./wasi-host.js";

export interface WasiMount {
  /** Where the guest sees it. */
  path: string;
  files: FilesCapability;
  /** The folder of `files` mounted (default `/`). */
  root?: string;
  /** A layer: readable, every change refused with `EROFS`. */
  readOnly?: boolean;
}

export type FilesMode = "auto" | "per-operation" | "copy";

export interface RunWasiOptions {
  /** The compiled program. Engines are supplied by the caller, never by this package. */
  module: WebAssembly.Module;
  args: string[];
  env?: Record<string, string>;
  mounts: WasiMount[];
  /**
   * The guest's working directory (default `/`): set as `PWD` and preopened as `.`. A program whose
   * libc keeps its own working directory needs a bootstrap to move there (`runPython` has one).
   */
  cwd?: string;
  stdin?: Uint8Array;
  files?: FilesMode;
  /** Bytes kept of stdout and of stderr each (default 1 MiB). */
  maxOutputBytes?: number;
  /** The largest file the guest may write: past it, `EFBIG` (default 256 MiB). */
  maxFileBytes?: number;
  /** Read-only files the host provides, mounted at `path` (a bootstrap module, say). */
  hostFiles?: { path: string; files: Record<string, string | Uint8Array> }[];
}

export interface WasiRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /**
   * Changes the capability refused when they were written back after the run: copy-in's
   * replayed changes, and files the guest left open for writing.
   */
  writeBackErrors: WriteBackError[];
}

interface Jspi {
  Suspending: new (fn: (...args: never[]) => Promise<unknown>) => unknown;
  promising: (fn: unknown) => (...args: unknown[]) => Promise<unknown>;
}

const jspi = WebAssembly as unknown as Partial<Jspi>;

/** Whether this runtime has JSPI (`WebAssembly.Suspending` and `promising`): workerd, Node 24+. */
export function hasJspi(): boolean {
  return typeof jspi.Suspending === "function" && typeof jspi.promising === "function";
}

export async function runWasi(options: RunWasiOptions): Promise<WasiRunResult> {
  const mode = options.files ?? "auto";
  const perOperation = mode === "per-operation" || (mode === "auto" && hasJspi());
  if (perOperation && !hasJspi()) {
    throw new Error(
      "per-operation files need JSPI (WebAssembly.Suspending), which this runtime lacks",
    );
  }

  const snapshots: SnapshotFs[] = [];
  const backends: { path: string; readOnly: boolean; fs: GuestFs }[] = await Promise.all(
    options.mounts.map(async (mount) => {
      let fs: GuestFs;
      if (perOperation) {
        fs = new LiveFs(mount.files, mount.root ?? "/");
      } else {
        const snapshot = await SnapshotFs.load(mount.files, mount.root ?? "/");
        // A layer is never written back.
        if (!mount.readOnly) snapshots.push(snapshot);
        fs = snapshot;
      }
      return { path: normalisePath(mount.path), readOnly: mount.readOnly === true, fs };
    }),
  );

  for (const set of options.hostFiles ?? []) {
    backends.push({ path: normalisePath(set.path), readOnly: true, fs: new StaticFs(set.files) });
  }

  const cwd = normalisePath(options.cwd ?? "/");
  const host = new WasiHost({
    args: options.args,
    env: { ...options.env, PWD: cwd },
    fs: new MountedFs(backends),
    preopens: preopensFor(
      backends.map((b) => b.path),
      cwd,
    ),
    ...(options.stdin ? { stdin: options.stdin } : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
    ...(options.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
  });

  const raw = host.imports();
  const imports: Record<string, unknown> = { ...raw };
  if (perOperation) {
    const { Suspending } = jspi as Jspi;
    for (const name of ASYNC_IMPORTS) {
      const fn = raw[name] as (...args: unknown[]) => unknown;
      imports[name] = new Suspending(async (...args: never[]) => fn(...args));
    }
  }
  const instance = await WebAssembly.instantiate(options.module, {
    wasi_snapshot_preview1: imports as WebAssembly.ModuleImports,
  });
  host.setMemory(instance.exports.memory as WebAssembly.Memory);
  const start = instance.exports._start as () => unknown;

  let exitCode = 0;
  try {
    if (perOperation) await (jspi as Jspi).promising(start)();
    else start();
  } catch (error) {
    if (!(error instanceof WasiExit)) throw error;
    exitCode = error.code;
  }

  const flushed = host.flushAll();
  const writeBackErrors: WriteBackError[] = isPromise(flushed) ? await flushed : flushed;
  for (const snapshot of snapshots) writeBackErrors.push(...(await snapshot.writeBack()));

  const decoder = new TextDecoder();
  return {
    exitCode,
    stdout: decoder.decode(host.stdout),
    stderr: decoder.decode(host.stderr),
    writeBackErrors,
  };
}

/**
 * The guest's preopened directories: each mount point, and the working directory as `.`, which
 * is how wasi-libc resolves relative paths.
 */
function preopensFor(mountPaths: string[], cwd: string): { name: string; path: string }[] {
  return [{ name: ".", path: cwd }, ...mountPaths.map((path) => ({ name: path, path }))];
}
