// The guest's whole file tree: the mounts it was given, nothing else. A guest path belongs to the
// mount with the longest path containing it. Mount points, and the folders leading to them, are
// directories even when the backend under them has no such folder. A read-only mount (a layer)
// refuses every change with `EROFS`; so do mount points themselves. A rename across mounts is
// `EXDEV`, as across file systems.
import { FsError } from "./errors.js";
import type { DirEntry, EntryStat, GuestFs } from "./guest-fs.js";
import { drive, type Maybe, wait } from "./maybe.js";
import { isWithin, relativeTo } from "./paths.js";

export interface MountedBackend {
  /** Guest path of the mount point, normalised. */
  path: string;
  readOnly: boolean;
  fs: GuestFs;
}

const DIRECTORY: EntryStat = { kind: "directory", size: 0, mtimeMs: 0 };

export class MountedFs implements GuestFs {
  private readonly mounts: MountedBackend[];

  constructor(mounts: MountedBackend[]) {
    this.mounts = [...mounts].sort((a, b) => b.path.length - a.path.length);
  }

  /** The mount a guest path belongs to, and the path inside it. */
  private resolve(path: string): { mount: MountedBackend; inner: string } | undefined {
    const mount = this.mounts.find((m) => isWithin(path, m.path));
    return mount && { mount, inner: relativeTo(path, mount.path) };
  }

  /** Whether `path` is a mount point, or a folder leading to one. */
  private isMountPath(path: string): boolean {
    return this.mounts.some((m) => isWithin(m.path, path));
  }

  private writable(path: string): { mount: MountedBackend; inner: string } {
    if (this.mounts.some((m) => m.path === path)) throw new FsError("EROFS", path);
    const target = this.resolve(path);
    if (!target) throw new FsError("ENOENT", path);
    if (target.mount.readOnly) throw new FsError("EROFS", path);
    return target;
  }

  assertWritable(path: string): void {
    this.writable(path);
  }

  stat(path: string): Maybe<EntryStat | undefined> {
    if (this.isMountPath(path)) return DIRECTORY;
    const target = this.resolve(path);
    return target ? target.mount.fs.stat(target.inner) : undefined;
  }

  readdir(path: string): Maybe<DirEntry[]> {
    const mounts = this.mounts;
    const target = this.resolve(path);
    const mountPath = this.isMountPath(path);
    return drive(
      (function* () {
        let entries: DirEntry[] = [];
        if (target) {
          const stat = yield* wait(target.mount.fs.stat(target.inner));
          if (stat?.kind === "directory") {
            entries = yield* wait(target.mount.fs.readdir(target.inner));
          } else if (!mountPath) {
            throw new FsError(stat ? "ENOTDIR" : "ENOENT", path);
          }
        } else if (!mountPath) {
          throw new FsError("ENOENT", path);
        }
        // Mount points directly under this folder, and folders leading to deeper ones.
        const names = new Set(entries.map((e) => e.name));
        for (const mount of mounts) {
          if (mount.path === path || !isWithin(mount.path, path)) continue;
          const rest = relativeTo(mount.path, path).slice(1);
          const name = rest.split("/")[0] as string;
          if (!names.has(name)) {
            names.add(name);
            entries.push({ name, kind: "directory" });
          }
        }
        return entries;
      })(),
    );
  }

  read(path: string, offset: number, length: number): Maybe<Uint8Array> {
    const target = this.resolve(path);
    if (!target) throw new FsError("ENOENT", path);
    return target.mount.fs.read(target.inner, offset, length);
  }

  writeFile(path: string, data: Uint8Array): Maybe<void> {
    const { mount, inner } = this.writable(path);
    return mount.fs.writeFile(inner, data);
  }

  mkdir(path: string): Maybe<void> {
    const { mount, inner } = this.writable(path);
    return mount.fs.mkdir(inner);
  }

  remove(path: string): Maybe<void> {
    const { mount, inner } = this.writable(path);
    return mount.fs.remove(inner);
  }

  rename(from: string, to: string): Maybe<void> {
    const source = this.writable(from);
    const target = this.writable(to);
    if (source.mount !== target.mount) throw new FsError("EXDEV", to);
    return source.mount.fs.rename(source.inner, target.inner);
  }
}
