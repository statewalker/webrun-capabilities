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

// The interpreter's stack, and the buffer asyncify saves the suspended wasm stack into. QuickJS's
// stack check must trip well before the buffer fills: an overflowing unwind aborts the wasm from a
// promise callback, outside this run, and takes the host process down. quickjs-emscripten sets
// both to the same size (`setMaxStackSize`), and its default leaves the interpreter's limit above
// the 80 KiB buffer. 256 KiB keeps most recursion inside the host's own JS stack; what still
// exhausts it (generators, deep JSON) ends the run as the guest's error (below).
const STACK_BYTES = 256 * 1024;
const ASYNCIFY_BYTES = 8 * STACK_BYTES;
const DEFAULT_ASYNCIFY_BYTES = 81920;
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
  // `suspendable`: inside an async evaluation or job, where a host function may suspend. Guest
  // code the host reaches synchronously (a getter, `toJSON`) may not wait on a file.
  const state = { exited: false, exitCode: 0, timedOut: false, suspendable: false };
  const deadline = options.timeoutMs === undefined ? Infinity : Date.now() + options.timeoutMs;
  const stopped = () => state.exited || state.timedOut;

  const quickjs = await newQuickJSAsyncWASMModuleFromVariant(options.engine);
  const runtime = quickjs.newRuntime();
  boundStack(quickjs, runtime);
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
    canWait: () => state.suspendable || options.files === "copy",
  });

  // An error the script didn't catch ends the run, as in node. (After process.exit, the `Exit`
  // it throws, or the interrupt that follows, is no error.)
  const uncaught = (error: QuickJSHandle) => {
    if (!stopped()) {
      stderr.write(`${describe(ctx, error)}\n`);
      state.exited = true;
      state.exitCode = 1;
    }
    // dump() disposes some values itself (a promise).
    if (error.alive) error.dispose();
  };
  const suspendable = async <T>(run: () => Promise<T>): Promise<T> => {
    state.suspendable = true;
    try {
      return await run();
    } finally {
      state.suspendable = false;
    }
  };
  /** Evaluates guest code; its value when it is a number, else -1. */
  const evaluate = async (code: string): Promise<number> => {
    const result = await suspendable(() => ctx.evalCodeAsync(code));
    if (result.error) {
      uncaught(result.error);
      return -1;
    }
    return result.value.consume((v) => (ctx.typeof(v) === "number" ? ctx.getNumber(v) : -1));
  };

  const boot = await suspendable(() => ctx.evalCodeAsync(GUEST_NODE, "light-container:node.js"));
  if (boot.error) {
    const message = describe(ctx, boot.error);
    boot.error.dispose();
    throw new Error(`the light container's node environment failed to start: ${message}`);
  }
  boot.value.dispose();

  try {
    await evaluate("globalThis.__lightContainer.main()");
    while (!stopped()) {
      while (!stopped() && runtime.hasPendingJob()) {
        const job = await suspendable(() => runOneJob(runtime));
        if ("error" in job) uncaught(job.error);
        if (Date.now() > deadline) state.timedOut = true;
      }
      if (stopped()) break;
      const delay = await evaluate("globalThis.__lightContainer.nextTimer()");
      if (delay < 0) break;
      if (Date.now() + delay > deadline) {
        await sleep(Math.max(0, deadline - Date.now()));
        state.timedOut = true;
        break;
      }
      await sleep(delay);
      await evaluate("globalThis.__lightContainer.fireTimers()");
    }
  } catch (error) {
    if (error instanceof RangeError && /call stack/i.test(error.message) && !stopped()) {
      // The guest ran the host's own JS stack out (a recursion QuickJS's limit doesn't catch:
      // generators, deep JSON). The run ends as the guest's uncaught error; the engine's state is
      // undefined after this, so no more guest code runs.
      stderr.write(`Uncaught RangeError: ${error.message}\n`);
      state.exited = true;
      state.exitCode = 1;
    } else {
      // A failure of the host itself: what the guest wrote is still written back, and the
      // original error is the one thrown.
      try {
        await tree.writeBack();
      } catch {}
      throw error;
    }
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

/**
 * An uncaught value as node prints it. It reads only `name`, `message` and `stack` (never
 * `toJSON` or `dump`, which run more guest code), and only when they are strings.
 */
function describe(ctx: QuickJSAsyncContext, error: QuickJSHandle): string {
  if (ctx.typeof(error) !== "object" && ctx.typeof(error) !== "function") {
    return `Uncaught ${String(ctx.dump(error))}`;
  }
  const text = (key: string): string | undefined => {
    try {
      return ctx
        .getProp(error, key)
        .consume((v) => (ctx.typeof(v) === "string" ? ctx.getString(v) : undefined));
    } catch {
      return undefined;
    }
  };
  const message = text("message");
  if (message === undefined) return "Uncaught [object]";
  const stack = text("stack");
  return `Uncaught ${text("name") ?? "Error"}: ${message}${stack ? `\n${stack.replace(/\n$/, "")}` : ""}`;
}

/**
 * Bounds the interpreter's stack, then grows asyncify's buffer past it. The buffer's size is a
 * field of the emscripten module's `Asyncify` object with a minified name: found by its default
 * value, and the run refuses to start when it isn't there (another build of the engine).
 */
function boundStack(quickjs: object, runtime: { setMaxStackSize(bytes: number): void }): void {
  const asyncify = (quickjs as { module?: { Asyncify?: Record<string, unknown> } }).module
    ?.Asyncify;
  const key = asyncify && Object.keys(asyncify).find((k) => asyncify[k] === DEFAULT_ASYNCIFY_BYTES);
  runtime.setMaxStackSize(STACK_BYTES);
  if (!asyncify || !key || asyncify[key] !== STACK_BYTES) {
    throw new Error(
      "runQuickJs: this QuickJS build's asyncify stack can't be sized (an asyncify build of quickjs-emscripten 0.32 is needed)",
    );
  }
  asyncify[key] = ASYNCIFY_BYTES;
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
  /** Whether a file operation may wait now (per operation, only inside async evaluation). */
  canWait(): boolean;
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
      if (host.stopped() || !host.canWait()) return fsError(new FsError("EIO"));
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
    if (host.stopped() || !host.canWait()) return fsError(new FsError("EIO"));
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
