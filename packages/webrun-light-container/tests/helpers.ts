import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import quickjsAsyncify from "@jitl/quickjs-wasmfile-release-asyncify";
import type { FilesApi } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { newVariant, type QuickJSAsyncVariant } from "quickjs-emscripten-core";

const require = createRequire(import.meta.url);

let python: WebAssembly.Module | undefined;

/** CPython 3.12 for WASI (VMware Wasm Labs' build), the engine a caller would supply. */
export function pythonModule(): WebAssembly.Module {
  python ??= new WebAssembly.Module(
    readFileSync(require.resolve("@antonz/python-wasi/dist/python.wasm")),
  );
  return python;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A FilesApi holding the given text files. */
export async function memFiles(files: Record<string, string> = {}): Promise<FilesApi> {
  const api = new MemFilesApi();
  for (const [path, text] of Object.entries(files)) await api.write(path, [encoder.encode(text)]);
  return api;
}

export async function readText(api: FilesApi, path: string): Promise<string | undefined> {
  if (!(await api.exists(path))) return undefined;
  const chunks: Uint8Array[] = [];
  for await (const chunk of api.read(path)) chunks.push(chunk);
  return decoder.decode(concat(chunks));
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function refused(path: string): Error {
  return Object.assign(new Error(`EACCES: may not touch '${path}'`), { code: "EACCES" });
}

/**
 * A FilesApi that refuses every operation on the paths `denied` matches, as a capability's gate
 * would, and records each call it receives (method and path), so a test can see that every guest
 * operation reached the capability.
 */
export function gated(
  api: FilesApi,
  denied: (path: string) => boolean,
): FilesApi & { calls: string[] } {
  const calls: string[] = [];
  const check = (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    if (denied(path)) throw refused(path);
  };
  return {
    calls,
    read(path, options) {
      const inner = api.read(path, options);
      return (async function* () {
        check("read", path);
        yield* inner;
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
      const inner = api.list(path, options);
      return (async function* () {
        check("list", path);
        yield* inner;
      })();
    },
    async stats(path) {
      check("stats", path);
      return api.stats(path);
    },
    async exists(path) {
      check("exists", path);
      return api.exists(path);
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
    async copy(source, target) {
      check("copy", source);
      check("copy", target);
      return api.copy(source, target);
    },
  };
}

let quickjs: QuickJSAsyncVariant | undefined;

/** QuickJS (the asyncify build), the engine a caller would supply, compiled once for all tests. */
export function quickjsEngine(): QuickJSAsyncVariant {
  quickjs ??= newVariant(quickjsAsyncify, {
    wasmModule: new WebAssembly.Module(
      readFileSync(require.resolve("@jitl/quickjs-wasmfile-release-asyncify/wasm")),
    ),
  });
  return quickjs;
}
