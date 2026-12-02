// The copy-in backend, for runtimes without JSPI (Node 22): before the run, the mount's files
// are read through the capability into memory; the guest works on that copy synchronously; after
// the run, its changes are replayed through the capability in the order the guest made them. A file
// the capability refuses to read stays visible (the listing allowed it) but refuses every read
// with `EACCES`. A change the capability refuses on write-back can no longer reach the guest: it
// is reported in the run's result instead.

import { codeOf, type FsCode, FsError } from "./errors.js";
import type { FilesCapability } from "./files-capability.js";
import type { DirEntry, EntryStat, GuestFs } from "./guest-fs.js";
import { isWithin, joinPath, nameOf, parentOf, relativeTo } from "./paths.js";

interface Entry {
  kind: "file" | "directory";
  data?: Uint8Array;
  mtimeMs: number;
  /** The capability refused to read this file. */
  denied?: boolean;
  size: number;
}

type Change =
  | { op: "write"; path: string; data: Uint8Array }
  | { op: "mkdir"; path: string }
  | { op: "remove"; path: string }
  | { op: "rename"; from: string; to: string };

export interface WriteBackError {
  /** The path in the capability the change was refused on. */
  path: string;
  code: FsCode;
}

export class SnapshotFs implements GuestFs {
  private readonly entries = new Map<string, Entry>();
  private readonly changes: Change[] = [];

  private constructor(
    private readonly files: FilesCapability,
    private readonly root: string,
  ) {
    this.entries.set("/", { kind: "directory", mtimeMs: 0, size: 0 });
  }

  /** Reads the mount's tree (under `root`) into memory. */
  static async load(files: FilesCapability, root = "/"): Promise<SnapshotFs> {
    const fs = new SnapshotFs(files, root);
    for await (const info of files.list(root, { recursive: true })) {
      const path = relativeTo(info.path, root);
      if (info.kind === "directory") {
        fs.entries.set(path, { kind: "directory", mtimeMs: 0, size: 0 });
        continue;
      }
      const entry: Entry = { kind: "file", mtimeMs: info.lastModified, size: info.size };
      try {
        entry.data = await readAll(files, info.path);
        entry.size = entry.data.length;
      } catch (error) {
        const code = codeOf(error);
        if (code !== "EACCES" && code !== "EPERM") throw error;
        entry.denied = true;
      }
      fs.entries.set(path, entry);
    }
    return fs;
  }

  stat(path: string): EntryStat | undefined {
    const entry = this.entries.get(path);
    if (!entry) return undefined;
    return { kind: entry.kind, size: entry.size, mtimeMs: entry.mtimeMs };
  }

  readdir(path: string): DirEntry[] {
    const out: DirEntry[] = [];
    for (const [entryPath, entry] of this.entries) {
      if (entryPath !== "/" && parentOf(entryPath) === path) {
        out.push({ name: nameOf(entryPath), kind: entry.kind });
      }
    }
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  read(path: string, offset: number, length: number): Uint8Array {
    const entry = this.entries.get(path);
    if (!entry) throw new FsError("ENOENT", path);
    if (entry.kind === "directory") throw new FsError("EISDIR", path);
    if (entry.denied || !entry.data) throw new FsError("EACCES", path);
    return entry.data.slice(offset, offset + Math.max(0, length));
  }

  writeFile(path: string, data: Uint8Array): void {
    const copy = data.slice();
    this.entries.set(path, { kind: "file", data: copy, size: copy.length, mtimeMs: Date.now() });
    this.changes.push({ op: "write", path, data: copy });
  }

  mkdir(path: string): void {
    this.entries.set(path, { kind: "directory", mtimeMs: Date.now(), size: 0 });
    this.changes.push({ op: "mkdir", path });
  }

  remove(path: string): void {
    if (!this.entries.has(path)) throw new FsError("ENOENT", path);
    for (const key of [...this.entries.keys()]) {
      if (isWithin(key, path)) this.entries.delete(key);
    }
    this.changes.push({ op: "remove", path });
  }

  rename(from: string, to: string): void {
    if (!this.entries.has(from)) throw new FsError("ENOENT", from);
    for (const key of [...this.entries.keys()]) {
      if (isWithin(key, to)) this.entries.delete(key);
    }
    const moved: [string, Entry][] = [];
    for (const [key, entry] of this.entries) {
      if (isWithin(key, from)) moved.push([key, entry]);
    }
    for (const [key, entry] of moved) {
      this.entries.delete(key);
      this.entries.set(to + key.slice(from.length), entry);
    }
    this.changes.push({ op: "rename", from, to });
  }

  /** Replays the guest's changes through the capability, in order; returns the refused ones. */
  async writeBack(): Promise<WriteBackError[]> {
    const errors: WriteBackError[] = [];
    for (const change of this.changes.splice(0)) {
      const target = joinPath(this.root, change.op === "rename" ? change.from : change.path);
      try {
        if (change.op === "write") await this.files.write(target, [change.data]);
        else if (change.op === "mkdir") await this.files.mkdir(target);
        else if (change.op === "remove") await this.files.remove(target);
        else await this.files.move(target, joinPath(this.root, change.to));
      } catch (error) {
        const code = codeOf(error);
        // One refusal per path and code: a file created on open and written on close is one change.
        if (!errors.some((e) => e.path === target && e.code === code))
          errors.push({ path: target, code });
      }
    }
    return errors;
  }
}

async function readAll(files: FilesCapability, path: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of files.read(path)) {
    chunks.push(chunk);
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
