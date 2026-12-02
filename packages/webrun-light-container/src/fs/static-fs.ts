// A fixed, read-only set of files the host provides to the guest (a bootstrap module, say), held
// in memory. Mounted read-only, so every change is refused before it reaches it.
import { FsError } from "./errors.js";
import type { DirEntry, EntryStat, GuestFs } from "./guest-fs.js";
import { normalisePath, parentOf } from "./paths.js";

export class StaticFs implements GuestFs {
  private readonly files = new Map<string, Uint8Array>();
  private readonly dirs = new Set<string>(["/"]);

  constructor(files: Record<string, string | Uint8Array>) {
    const encoder = new TextEncoder();
    for (const [name, content] of Object.entries(files)) {
      const path = normalisePath(name);
      this.files.set(path, typeof content === "string" ? encoder.encode(content) : content);
      for (let dir = parentOf(path); dir !== "/"; dir = parentOf(dir)) this.dirs.add(dir);
    }
  }

  stat(path: string): EntryStat | undefined {
    if (this.dirs.has(path)) return { kind: "directory", size: 0, mtimeMs: 0 };
    const data = this.files.get(path);
    return data ? { kind: "file", size: data.length, mtimeMs: 0 } : undefined;
  }

  readdir(path: string): DirEntry[] {
    if (!this.dirs.has(path)) throw new FsError(this.files.has(path) ? "ENOTDIR" : "ENOENT", path);
    const out: DirEntry[] = [];
    for (const dir of this.dirs) {
      if (dir !== "/" && parentOf(dir) === path)
        out.push({ name: dir.slice(path.length).replace(/^\//, ""), kind: "directory" });
    }
    for (const file of this.files.keys()) {
      if (parentOf(file) === path)
        out.push({ name: file.slice(file.lastIndexOf("/") + 1), kind: "file" });
    }
    return out;
  }

  read(path: string, offset: number, length: number): Uint8Array {
    const data = this.files.get(path);
    if (!data) throw new FsError(this.dirs.has(path) ? "EISDIR" : "ENOENT", path);
    return data.slice(offset, offset + Math.max(0, length));
  }

  writeFile(path: string): never {
    throw new FsError("EROFS", path);
  }

  mkdir(path: string): never {
    throw new FsError("EROFS", path);
  }

  remove(path: string): never {
    throw new FsError("EROFS", path);
  }

  rename(from: string): never {
    throw new FsError("EROFS", from);
  }
}
