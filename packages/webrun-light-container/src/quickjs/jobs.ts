// Runs one pending promise job so that the host functions it calls may suspend. quickjs-emscripten
// (0.32) runs jobs through a synchronous binding, and an asyncified host call inside one
// corrupts the runtime; the asyncify build exports the same C function, so this binds it through
// emscripten's `cwrap` with `async`, which returns a promise when the call suspended. It reads the
// runtime's internals: pinned to quickjs-emscripten-core's minor version in the catalog.
import type { QuickJSAsyncRuntime, QuickJSContext, QuickJSHandle } from "quickjs-emscripten-core";

interface RuntimeInternals {
  rt: { value: number };
  ffi: { module: EmscriptenLike; QTS_FreeValuePointerRuntime(rt: number, value: number): void };
  memory: { newMutablePointerArray(n: number): PointerArray };
  contextMap: Map<number, QuickJSContext>;
}

interface PointerArray {
  value: { ptr: number };
  dispose(): void;
}

interface EmscriptenLike {
  cwrap(
    name: string,
    returns: "number",
    args: "number"[],
    options: { async: true },
  ): (...args: number[]) => number | Promise<number>;
  HEAPU8: Uint8Array;
}

export type JobResult = { ran: number } | { error: QuickJSHandle };

const bound = new WeakMap<
  object,
  (rt: number, max: number, out: number) => number | Promise<number>
>();

/** Runs at most one pending job; `ran: 0` when none was pending. */
export async function runOneJob(runtime: QuickJSAsyncRuntime): Promise<JobResult> {
  const internals = runtime as unknown as RuntimeInternals;
  const module = internals.ffi.module;
  let execute = bound.get(module);
  if (!execute) {
    execute = module.cwrap("QTS_ExecutePendingJob", "number", ["number", "number", "number"], {
      async: true,
    });
    bound.set(module, execute);
  }
  const out = internals.memory.newMutablePointerArray(1);
  let valuePtr: number;
  let ctxPtr: number;
  try {
    valuePtr = await execute(internals.rt.value, 1, out.value.ptr);
    // The memory may have grown while the job was suspended: read through a fresh view.
    ctxPtr = new DataView(module.HEAPU8.buffer).getInt32(out.value.ptr, true);
  } finally {
    out.dispose();
  }
  if (ctxPtr === 0) {
    internals.ffi.QTS_FreeValuePointerRuntime(internals.rt.value, valuePtr);
    return { ran: 0 };
  }
  const context = internals.contextMap.get(ctxPtr);
  if (!context) throw new Error("a QuickJS job ran in a context this runtime doesn't know");
  const handle = (
    context as unknown as { getMemory(rt: number): { heapValueHandle(ptr: number): QuickJSHandle } }
  )
    .getMemory(internals.rt.value)
    .heapValueHandle(valuePtr);
  if (context.typeof(handle) === "number") {
    const ran = context.getNumber(handle);
    handle.dispose();
    return { ran };
  }
  return { error: handle };
}
