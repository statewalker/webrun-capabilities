// One run of a node-style script in QuickJS, on the mounts it is given. The engine is the
// caller's (an asyncify build of quickjs-emscripten, ideally with its wasm already compiled), and
// each run gets its own instance of it: asyncify allows one suspended call per instance, and
// quickjs-emscripten 0.32 can't free a runtime that has host functions, so the instance is
// dropped whole when the run ends.
//
// Files are reached per operation without JSPI: the asyncify build suspends the interpreter while
// a host function waits on the capability. Copy-in (`files: "copy"`) is there too.
import {
  type AsyncFunctionImplementation,
  newQuickJSAsyncWASMModuleFromVariant,
  type QuickJSAsyncContext,
  type QuickJSAsyncVariant,
  type QuickJSHandle,
  type VmCallResult,
} from "quickjs-emscripten-core";
import { codeOf, FsError } from "../fs/errors.js";
import type { GuestFs } from "../fs/guest-fs.js";
import { isPromise, type Maybe } from "../fs/maybe.js";
import { buildGuestTree, type HostFiles, type Mount } from "../fs/mounts.js";
import { normalisePath, parentOf } from "../fs/paths.js";
import type { WriteBackError } from "../fs/snapshot-fs.js";
import type { FilesMode } from "../wasi/run-wasi.js";
import { GUEST_NODE } from "./guest-node.js";
import { runOneJob } from "./jobs.js";

export interface RunQuickJsOptions {
  /** The engine: an asyncify variant (`@jitl/quickjs-wasmfile-release-asyncify`, say). */
  engine: QuickJSAsyncVariant;
  /** As node's: `["node", "script.js", ...args]` or `["node", "-e", code, ...args]`. */
  args: string[];
  env?: Record<string, string>;
  mounts: Mount[];
  /** The guest's working directory (default `/`). */
  cwd?: string;
  stdin?: Uint8Array;
  /** `auto` and `per-operation` are the same here: per operation works on every runtime. */
  files?: FilesMode;
  /** Bytes kept of stdout and of stderr each (default 1 MiB). */
  maxOutputBytes?: number;
  hostFiles?: HostFiles[];
  /** Wall-clock limit; the interpreter is interrupted when it passes (exit code 124). */
  timeoutMs?: number;
  /** The interpreter's heap limit in bytes. */
  memoryBytes?: number;
}

export interface QuickJsRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Copy-in only: changes the capability refused when they were written back after the run. */
  writeBackErrors: WriteBackError[];
  /** Stopped at `timeoutMs`. */
  timedOut: boolean;
}

const DEFAULT_MAX_OUTPUT = 1 << 20;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

class Output {
  private readonly chunks: Uint8Array[] = [];
  private size = 0;
  constructor(private readonly max: number) {}
  write(text: string): void {
    if (this.size >= this.max) return;
    const bytes = encoder.encode(text);
    const kept = bytes.length > this.max - this.size ? bytes.slice(0, this.max - this.size) : bytes;
    this.chunks.push(kept);
    this.size += kept.length;
  }
  text(): string {
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return decoder.decode(out);
  }
}

export async function runQuickJs(options: RunQuickJsOptions): Promise<QuickJsRunResult> {
  const tree = await buildGuestTree(
    options.mounts,
    options.hostFiles ?? [],
    options.files !== "copy",
  );
  const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  const stdout = new Output(maxOutput);
  const stderr = new Output(maxOutput);
  const state = { exited: false, exitCode: 0, timedOut: false };
  const deadline = options.timeoutMs === undefined ? Infinity : Date.now() + options.timeoutMs;
  const stopped = () => state.exited || state.timedOut;

  const quickjs = await newQuickJSAsyncWASMModuleFromVariant(options.engine);
  const runtime = quickjs.newRuntime();
  if (options.memoryBytes !== undefined) runtime.setMemoryLimit(options.memoryBytes);
  runtime.setInterruptHandler(() => {
    if (state.exited) return true;
    if (Date.now() > deadline) state.timedOut = true;
    return state.timedOut;
  });
  const ctx = runtime.newContext();

  installHost(ctx, {
    fs: tree.fs,
    args: options.args,
    env: options.env ?? {},
    cwd: normalisePath(options.cwd ?? "/"),
    stdin: options.stdin ?? new Uint8Array(0),
    write: (fd, text) => {
      if (stopped()) return;
      (fd === 2 ? stderr : stdout).write(text);
    },
    exit: (code) => {
      if (state.exited) return;
      state.exited = true;
      state.exitCode = code;
    },
    setExitCode: (code) => {
      state.exitCode = code;
    },
    stopped,
  });

  // An error the script didn't catch ends the run, as in node. (After process.exit, the `Exit`
  // it throws, or the interrupt that follows, is no error.)
  const uncaught = (error: QuickJSHandle) => {
    if (!stopped()) {
      stderr.write(`${describe(ctx, error)}\n`);
      state.exited = true;
      state.exitCode = 1;
    }
    error.dispose();
  };
  const evaluate = async (code: string) => {
    const result = await ctx.evalCodeAsync(code);
    if (result.error) uncaught(result.error);
    else result.value.dispose();
  };

  const boot = await ctx.evalCodeAsync(GUEST_NODE, "light-container:node.js");
  if (boot.error) {
    const message = describe(ctx, boot.error);
    boot.error.dispose();
    throw new Error(`the light container's node environment failed to start: ${message}`);
  }
  boot.value.dispose();

  await evaluate("globalThis.__lightContainer.main()");
  while (!stopped()) {
    while (!stopped() && runtime.hasPendingJob()) {
      const job = await runOneJob(runtime);
      if ("error" in job) uncaught(job.error);
      if (Date.now() > deadline) state.timedOut = true;
    }
    if (stopped()) break;
    const next = ctx.evalCode("globalThis.__lightContainer.nextTimer()");
    const delay = next.error ? -1 : next.value.consume((v) => ctx.getNumber(v));
    if (next.error) uncaught(next.error);
    if (delay < 0) break;
    if (Date.now() + delay > deadline) {
      await sleep(Math.max(0, deadline - Date.now()));
      state.timedOut = true;
      break;
    }
    await sleep(delay);
    await evaluate("globalThis.__lightContainer.fireTimers()");
  }

  const writeBackErrors = await tree.writeBack();
  return {
    exitCode: state.timedOut && !state.exited ? 124 : state.exitCode,
    stdout: stdout.text(),
    stderr: stderr.text(),
    writeBackErrors,
    timedOut: state.timedOut && !state.exited,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(ctx: QuickJSAsyncContext, error: QuickJSHandle): string {
  const value = ctx.dump(error) as { name?: string; message?: string; stack?: string } | unknown;
  if (value && typeof value === "object" && "message" in value) {
    const {
      name = "Error",
      message = "",
      stack = "",
    } = value as {
      name?: string;
      message?: string;
      stack?: string;
    };
    return `Uncaught ${name}: ${message}${stack ? `\n${stack.replace(/\n$/, "")}` : ""}`;
  }
  return `Uncaught ${JSON.stringify(value)}`;
}

interface HostOptions {
  fs: GuestFs;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  stdin: Uint8Array;
  write(fd: number, text: string): void;
  exit(code: number): void;
  setExitCode(code: number): void;
  stopped(): boolean;
}

/** The `__lc` object the guest's node environment is built on. */
function installHost(ctx: QuickJSAsyncContext, host: HostOptions): void {
  const lc = ctx.newObject();
  const set = (name: string, handle: QuickJSHandle) => {
    ctx.setProp(lc, name, handle);
    handle.dispose();
  };
  const fsError = (error: unknown): VmCallResult<QuickJSHandle> => {
    // A bug in the host is not the guest's file error: let it surface as itself.
    if (
      error instanceof TypeError ||
      error instanceof RangeError ||
      error instanceof ReferenceError
    )
      throw error;
    const code = codeOf(error);
    const handle = ctx.newError({ name: "Error", message: code });
    ctx.setProp(handle, "code", ctx.newString(code));
    return { error: handle };
  };
  // The guest waits (suspended) while the result is a promise, and not at all when it isn't (the
  // copy-in path): quickjs-emscripten suspends only on a promise, though its type asks for one.
  const asyncified = (
    name: string,
    fn: (...handles: QuickJSHandle[]) => Maybe<VmCallResult<QuickJSHandle>>,
  ) => set(name, ctx.newAsyncifiedFunction(name, fn as AsyncFunctionImplementation));
  // A file operation on path arguments.
  const fileOp = (name: string, op: (...args: string[]) => Maybe<unknown>, argc = 1) => {
    asyncified(name, (...handles) => {
      if (host.stopped()) return fsError(new FsError("EIO"));
      const args = handles.slice(0, argc).map((h) => normalisePath(ctx.getString(h)));
      let result: Maybe<unknown>;
      try {
        result = op(...args);
      } catch (error) {
        return fsError(error);
      }
      if (!isPromise(result)) return { value: toHandle(ctx, result) };
      return result.then(
        (value) => ({ value: toHandle(ctx, value) }),
        (error) => fsError(error),
      );
    });
  };

  const { fs } = host;
  fileOp("stat", (path) => {
    const stat = fs.stat(path);
    return isPromise(stat) ? stat.then((s) => s ?? null) : (stat ?? null);
  });
  fileOp("readdir", (path) => fs.readdir(path));
  fileOp("readFile", (path) => readWhole(fs, path));
  // writeFile takes bytes, so it is bound by hand.
  asyncified("writeFile", (pathHandle, dataHandle) => {
    if (host.stopped()) return fsError(new FsError("EIO"));
    const path = normalisePath(ctx.getString(pathHandle));
    const data = ctx.getArrayBuffer(dataHandle).consume((bytes) => bytes.value.slice());
    try {
      const result = writeChecked(fs, path, data);
      if (!isPromise(result)) return { value: ctx.undefined };
      return result.then(
        () => ({ value: ctx.undefined }),
        (error) => fsError(error),
      );
    } catch (error) {
      return fsError(error);
    }
  });
  fileOp("mkdir", (path) => fs.mkdir(path));
  fileOp("remove", (path) => fs.remove(path));
  fileOp("rename", (from, to) => fs.rename(from as string, to as string), 2);

  set(
    "encode",
    ctx.newFunction("encode", (text) =>
      ctx.newArrayBuffer(encoder.encode(ctx.getString(text)).buffer),
    ),
  );
  set(
    "decode",
    ctx.newFunction("decode", (bytes) =>
      ctx.newString(ctx.getArrayBuffer(bytes).consume((b) => decoder.decode(b.value))),
    ),
  );
  set(
    "write",
    ctx.newFunction("write", (fd, text) => {
      host.write(ctx.getNumber(fd), ctx.getString(text));
    }),
  );
  set(
    "exit",
    ctx.newFunction("exit", (code) => {
      host.exit(ctx.getNumber(code));
    }),
  );
  set(
    "setExitCode",
    ctx.newFunction("setExitCode", (code) => {
      host.setExitCode(ctx.getNumber(code));
    }),
  );
  set(
    "stdin",
    ctx.newFunction("stdin", () => ctx.newArrayBuffer(host.stdin.slice().buffer)),
  );
  set("argv", toHandle(ctx, host.args));
  set("env", toHandle(ctx, host.env));
  set("cwd", ctx.newString(host.cwd));
  ctx.setProp(ctx.global, "__lc", lc);
  lc.dispose();
}

/** The whole file, as Node's readFile reads it: missing is ENOENT, a directory EISDIR. */
function readWhole(fs: GuestFs, path: string): Maybe<Uint8Array> {
  const read = (stat: Awaited<ReturnType<GuestFs["stat"]>>): Maybe<Uint8Array> => {
    if (!stat) throw new FsError("ENOENT", path);
    if (stat.kind === "directory") throw new FsError("EISDIR", path);
    return fs.read(path, 0, stat.size);
  };
  const stat = fs.stat(path);
  return isPromise(stat) ? stat.then(read) : read(stat);
}

/** Writes a whole file whose folder must exist, as Node's writeFile does. */
function writeChecked(fs: GuestFs, path: string, data: Uint8Array): Maybe<void> {
  const write = (parent: Awaited<ReturnType<GuestFs["stat"]>>): Maybe<void> => {
    if (!parent) throw new FsError("ENOENT", path);
    if (parent.kind !== "directory") throw new FsError("ENOTDIR", path);
    return fs.writeFile(path, data);
  };
  const parent = fs.stat(parentOf(path));
  return isPromise(parent) ? parent.then(write) : write(parent);
}

/** A host value in the guest: JSON-like values, and bytes as an ArrayBuffer. */
function toHandle(ctx: QuickJSAsyncContext, value: unknown): QuickJSHandle {
  if (value === undefined) return ctx.undefined;
  if (value === null) return ctx.null;
  if (typeof value === "boolean") return value ? ctx.true : ctx.false;
  if (typeof value === "number") return ctx.newNumber(value);
  if (typeof value === "string") return ctx.newString(value);
  if (value instanceof Uint8Array) {
    return ctx.newArrayBuffer(
      value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
    );
  }
  if (Array.isArray(value)) {
    const array = ctx.newArray();
    value.forEach((item, index) => {
      const handle = toHandle(ctx, item);
      ctx.setProp(array, index, handle);
      handle.dispose();
    });
    return array;
  }
  const object = ctx.newObject();
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const handle = toHandle(ctx, item);
    ctx.setProp(object, key, handle);
    handle.dispose();
  }
  return object;
}
