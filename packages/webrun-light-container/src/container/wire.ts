// A files capability as it crosses into a Worker Loader isolate: a plain object whose members are
// functions. Worker RPC passes functions by reference (workerd and cellb alike), so each guest
// operation is one call back into the parent, where the caller's capability decides it. Plain
// values only cross: bytes as `Uint8Array`, listings as arrays. A refusal crosses as an error
// whose message starts with its code (`EACCES: …`), which `codeOf` reads on the other side.
import { codeOf } from "../fs/errors.js";
import type {
  FilesCapability,
  FilesCapabilityEntry,
  FilesCapabilityStats,
} from "../fs/files-capability.js";
import { isWithin, joinPath, normalisePath, relativeTo } from "../fs/paths.js";

export interface FilesWire {
  stats(path: string): Promise<FilesCapabilityStats | undefined>;
  list(path: string, recursive: boolean): Promise<FilesCapabilityEntry[]>;
  read(path: string, start: number, length: number): Promise<Uint8Array>;
  write(path: string, data: Uint8Array): Promise<void>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<boolean>;
  move(source: string, target: string): Promise<boolean>;
}

/** What a mount looks like on the wire. */
export interface MountWire {
  path: string;
  root?: string;
  readOnly?: boolean;
  files: FilesWire;
}

/** Errors as they leave the parent: code first, so nothing but the message has to survive. */
function codedCall<T>(revoked: () => boolean, run: () => Promise<T>): Promise<T> {
  const check = () => {
    if (revoked())
      throw Object.assign(new Error("EACCES: the run was stopped"), { code: "EACCES" });
  };
  const call = async () => {
    // A run that was stopped (timed out, destroyed) keeps no access, wherever its guest still is,
    check();
    const result = await run();
    // and a call in flight when it stopped does not hand its result to the guest.
    check();
    return result;
  };
  return call().catch((error: unknown) => {
    const code = codeOf(error);
    const message = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(message.startsWith(code) ? message : `${code}: ${message}`), {
      code,
    });
  });
}

/** Limits the parent enforces on a mount's wire, wherever the guest's own checks run. */
export interface WireLimits {
  /** Every path is placed under it; nothing above it is reachable. */
  root?: string;
  /** Every change is refused with `EROFS`. */
  readOnly?: boolean;
}

/**
 * The parent side: wraps the caller's capability. Once `revoked()` is true every call is refused,
 * so a guest that outlives its run (a timeout the runtime cannot enforce) changes nothing.
 * `limits` are applied here, not in the guest: an engine whose routing runs in the script's own
 * interpreter (python-workers) hands the script the wire itself.
 */
export function filesToWire(
  files: FilesCapability,
  revoked: () => boolean = () => false,
  limits: WireLimits = {},
): FilesWire {
  const coded = <T>(run: () => Promise<T>) => codedCall(revoked, run);
  const root = normalisePath(limits.root ?? "/");
  // `normalisePath` never climbs above `/`, so the result stays under `root`.
  const inRoot = (path: string) => joinPath(root, normalisePath(String(path)));
  const change = <T>(path: string, run: () => Promise<T>) =>
    coded(() => {
      if (limits.readOnly)
        throw Object.assign(new Error(`EROFS: read-only mount: '${path}'`), { code: "EROFS" });
      return run();
    });
  return {
    stats: (path) => coded(() => files.stats(inRoot(path))),
    list: (path, recursive) =>
      coded(async () => {
        const entries: FilesCapabilityEntry[] = [];
        for await (const entry of files.list(inRoot(path), { recursive })) {
          const inner = normalisePath(entry.path);
          // An entry the capability lists outside the root is not the guest's to see.
          if (!isWithin(inner, root)) continue;
          entries.push({ ...entry, path: relativeTo(inner, root) });
        }
        return entries;
      }),
    read: (path, start, length) =>
      coded(async () => {
        const chunks: Uint8Array[] = [];
        let total = 0;
        for await (const chunk of files.read(inRoot(path), { start, length })) {
          chunks.push(chunk);
          total += chunk.length;
        }
        // Always a copy (a capability may hand out views of its own storage).
        const out = new Uint8Array(total);
        let at = 0;
        for (const chunk of chunks) {
          out.set(chunk, at);
          at += chunk.length;
        }
        return out;
      }),
    write: (path, data) => change(path, () => files.write(inRoot(path), [data])),
    mkdir: (path) => change(path, () => files.mkdir(inRoot(path))),
    remove: (path) => change(path, () => files.remove(inRoot(path))),
    move: (source, target) => change(source, () => files.move(inRoot(source), inRoot(target))),
  };
}

/** The guest side: the wire as a capability the engines take. */
export function filesFromWire(wire: FilesWire): FilesCapability {
  return {
    read(path, options) {
      return (async function* () {
        yield await wire.read(
          path,
          options?.start ?? 0,
          options?.length ?? Number.MAX_SAFE_INTEGER,
        );
      })();
    },
    async write(path, content) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of content) {
        chunks.push(chunk);
        total += chunk.length;
      }
      const data = chunks.length === 1 ? (chunks[0] as Uint8Array) : new Uint8Array(total);
      if (chunks.length !== 1) {
        let at = 0;
        for (const chunk of chunks) {
          data.set(chunk, at);
          at += chunk.length;
        }
      }
      await wire.write(path, data);
    },
    mkdir: (path) => wire.mkdir(path),
    list(path, options) {
      return (async function* () {
        yield* await wire.list(path, options?.recursive === true);
      })();
    },
    stats: (path) => wire.stats(path),
    remove: (path) => wire.remove(path),
    move: (source, target) => wire.move(source, target),
  };
}
