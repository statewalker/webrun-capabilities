// The per-operation backend: every guest operation is one call on the capability (rooted at
// `root`), so the capability decides each one when it happens. Its results are promises: the
// guest waits on them through JSPI.

import { FsError } from "./errors.js";
import type { FilesCapability } from "./files-capability.js";
import type { DirEntry, EntryStat, GuestFs } from "./guest-fs.js";
import { joinPath } from "./paths.js";

export class LiveFs implements GuestFs {
  constructor(
    private readonly files: FilesCapability,
    private readonly root = "/",
  ) {}

  private at(path: string): string {
    return joinPath(this.root, path);
  }

  async stat(path: string): Promise<EntryStat | undefined> {
    if (path === "/") return { kind: "directory", size: 0, mtimeMs: 0 };
    const stats = await this.files.stats(this.at(path));
    if (!stats) return undefined;
    return stats.kind === "file"
      ? { kind: "file", size: stats.size, mtimeMs: stats.lastModified }
      : { kind: "directory", size: 0, mtimeMs: 0 };
  }

  async readdir(path: string): Promise<DirEntry[]> {
    const entries: DirEntry[] = [];
    for await (const entry of this.files.list(this.at(path))) {
      entries.push({ name: entry.name, kind: entry.kind });
    }
    return entries;
  }

  async read(path: string, offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of this.files.read(this.at(path), { start: offset, length })) {
      chunks.push(chunk);
      total += chunk.length;
    }
    // Always a copy: a capability may hand out a view of its own storage (MemFilesApi does), and
    // the guest must not change that without a write.
    if (chunks.length === 1) return (chunks[0] as Uint8Array).slice();
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    await this.files.write(this.at(path), [data]);
  }

  async mkdir(path: string): Promise<void> {
    await this.files.mkdir(this.at(path));
  }

  async remove(path: string): Promise<void> {
    if (!(await this.files.remove(this.at(path)))) throw new FsError("ENOENT", path);
  }

  async rename(from: string, to: string): Promise<void> {
    if (!(await this.files.move(this.at(from), this.at(to)))) throw new FsError("ENOENT", from);
  }
}
