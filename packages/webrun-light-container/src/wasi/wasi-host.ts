// A WASI preview 1 host in plain JavaScript whose file system is a `GuestFs`: no threads, no
// `eval`, no host file system. Standard streams are buffers; clocks and randomness come from the
// web platform; sockets, links and symlinks are not there (`ENOSYS`).
//
// File operations are generators run by `drive`, so one implementation serves both paths: on the
// copy-in path every value is plain and the imports return at once; on the per-operation path
// the imports that touch files return promises, and `runWasi` wraps them in
// `WebAssembly.Suspending` so the guest waits on each FilesApi call (JSPI).
//
// Files opened for writing are kept in memory from `open` to `close` (or `fd_sync`) and written
// through the FilesApi in one call then, since FilesApi replaces whole files. Files opened only
// for reading are read through the FilesApi on each read, from the requested offset.
import { codeOf, type FsCode, FsError } from "../fs/errors.js";
import type { DirEntry, EntryStat, GuestFs } from "../fs/guest-fs.js";
import { drive, isPromise, type Maybe, wait } from "../fs/maybe.js";
import { normalisePath, parentOf } from "../fs/paths.js";
import type { WriteBackError } from "../fs/snapshot-fs.js";

// WASI errno values (wasi_snapshot_preview1).
const ERRNO: Record<FsCode | "ESUCCESS" | "ENOTSUP", number> = {
  ESUCCESS: 0,
  EACCES: 2,
  EBADF: 8,
  EEXIST: 20,
  EFBIG: 22,
  EINVAL: 28,
  EIO: 29,
  EISDIR: 31,
  ENOENT: 44,
  ENOSYS: 52,
  ENOTDIR: 54,
  ENOTEMPTY: 55,
  ENOTSUP: 58,
  EPERM: 63,
  EROFS: 69,
  ESPIPE: 70,
  EXDEV: 75,
};

const FILETYPE_CHARACTER_DEVICE = 2;
const FILETYPE_DIRECTORY = 3;
const FILETYPE_REGULAR_FILE = 4;

const OFLAGS_CREAT = 1;
const OFLAGS_DIRECTORY = 2;
const OFLAGS_EXCL = 4;
const OFLAGS_TRUNC = 8;
const FDFLAGS_APPEND = 1;
const RIGHTS_FD_READ = 1n << 1n;
const RIGHTS_FD_WRITE = 1n << 6n;
const ALL_RIGHTS = (1n << 30n) - 1n;

const WHENCE_SET = 0;
const WHENCE_CUR = 1;
const WHENCE_END = 2;

/** `proc_exit`, carried out of the guest as an exception. */
export class WasiExit {
  constructor(readonly code: number) {}
}

interface StdioFd {
  kind: "stdin" | "stdout" | "stderr";
}

interface DirFd {
  kind: "dir";
  path: string;
  /** The guest name of a preopened directory. */
  preopen?: string;
  /** The listing, read on the first `fd_readdir`. */
  entries?: DirEntry[];
}

interface FileFd {
  kind: "file";
  path: string;
  offset: number;
  append: boolean;
  /** Size and time when opened (read-only files) or of the buffer (writable ones). */
  stat: EntryStat;
  /** The content, for a file opened for writing. */
  buffer?: Uint8Array;
  size: number;
  dirty: boolean;
}

type Fd = StdioFd | DirFd | FileFd;

export interface WasiHostOptions {
  args: string[];
  env: Record<string, string>;
  fs: GuestFs;
  /**
   * The preopened directories, in fd order from 3: the name the guest sees and the guest path it
   * stands for (a name of `.` is how wasi-libc finds the working directory).
   */
  preopens: { name: string; path: string }[];
  stdin?: Uint8Array;
  /** Bytes kept of stdout and of stderr each; output past it is dropped (default 1 MiB). */
  maxOutputBytes?: number;
  /** The largest file the guest may write: past it, `EFBIG` (default 256 MiB). */
  maxFileBytes?: number;
}

/** The imports that may wait on the file system (wrapped in `WebAssembly.Suspending` with JSPI). */
export const ASYNC_IMPORTS = [
  "fd_close",
  "fd_datasync",
  "fd_pread",
  "fd_read",
  "fd_readdir",
  "fd_sync",
  "path_create_directory",
  "path_filestat_get",
  "path_open",
  "path_readlink",
  "path_remove_directory",
  "path_rename",
  "path_unlink_file",
] as const;

const encoder = new TextEncoder();

/** The largest file a guest may write (in the host's memory until it is written back). */
export const DEFAULT_MAX_FILE_BYTES = 256 * 1024 * 1024;

export class WasiHost {
  private memory?: WebAssembly.Memory;
  private readonly fds = new Map<number, Fd>();
  private nextFd: number;
  private readonly stdin: Uint8Array;
  private stdinOffset = 0;
  private readonly out = { stdout: new OutputBuffer(), stderr: new OutputBuffer() };
  private readonly fs: GuestFs;
  private readonly args: Uint8Array[];
  private readonly env: Uint8Array[];
  private readonly maxFileBytes: number;

  constructor(options: WasiHostOptions) {
    this.fs = options.fs;
    this.args = options.args.map((a) => encoder.encode(`${a}\0`));
    this.env = Object.entries(options.env).map(([k, v]) => encoder.encode(`${k}=${v}\0`));
    this.stdin = options.stdin ?? new Uint8Array(0);
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const max = options.maxOutputBytes ?? 1024 * 1024;
    this.out.stdout.max = max;
    this.out.stderr.max = max;
    this.fds.set(0, { kind: "stdin" });
    this.fds.set(1, { kind: "stdout" });
    this.fds.set(2, { kind: "stderr" });
    let fd = 3;
    for (const preopen of options.preopens) {
      this.fds.set(fd++, { kind: "dir", path: normalisePath(preopen.path), preopen: preopen.name });
    }
    this.nextFd = fd;
  }

  setMemory(memory: WebAssembly.Memory): void {
    this.memory = memory;
  }

  get stdout(): Uint8Array {
    return this.out.stdout.bytes();
  }

  get stderr(): Uint8Array {
    return this.out.stderr.bytes();
  }

  /**
   * Writes back every file still open for writing (at the end of a run). A refused write is
   * reported, not thrown: the run's result stands.
   */
  flushAll(): Maybe<WriteBackError[]> {
    const self = this;
    return drive(
      (function* () {
        const errors: WriteBackError[] = [];
        for (const fd of self.fds.values()) {
          if (fd.kind !== "file" || !fd.dirty) continue;
          try {
            yield* self.flush(fd);
          } catch (error) {
            errors.push({ path: fd.path, code: codeOf(error) });
          }
        }
        return errors;
      })(),
    );
  }

  /** The `wasi_snapshot_preview1` import object. */
  imports(): Record<string, (...args: never[]) => unknown> {
    return {
      args_get: (argv: number, buf: number) => this.writeStrings(this.args, argv, buf),
      args_sizes_get: (count: number, size: number) => this.writeSizes(this.args, count, size),
      environ_get: (environ: number, buf: number) => this.writeStrings(this.env, environ, buf),
      environ_sizes_get: (count: number, size: number) => this.writeSizes(this.env, count, size),
      clock_res_get: (_id: number, res: number) => {
        this.view().setBigUint64(res, 1000n, true);
        return ERRNO.ESUCCESS;
      },
      clock_time_get: (id: number, _precision: bigint, time: number) => {
        const ns =
          id === 0 ? BigInt(Date.now()) * 1_000_000n : BigInt(Math.round(performance.now() * 1e6));
        this.view().setBigUint64(time, ns, true);
        return ERRNO.ESUCCESS;
      },
      fd_advise: () => ERRNO.ESUCCESS,
      fd_allocate: () => ERRNO.ESUCCESS,
      fd_close: (fd: number) => this.guard(this.close(fd)),
      fd_datasync: (fd: number) => this.guard(this.sync(fd)),
      fd_sync: (fd: number) => this.guard(this.sync(fd)),
      fd_fdstat_get: (fd: number, ptr: number) => this.guard(() => this.fdstat(fd, ptr)),
      fd_fdstat_set_flags: () => ERRNO.ESUCCESS,
      fd_filestat_get: (fd: number, ptr: number) => this.guard(() => this.fdFilestat(fd, ptr)),
      fd_filestat_set_size: (fd: number, size: bigint) =>
        this.guard(() => this.setSize(fd, Number(size))),
      fd_filestat_set_times: () => ERRNO.ESUCCESS,
      fd_pread: (fd: number, iovs: number, n: number, offset: bigint, nread: number) =>
        this.guard(this.readv(fd, iovs, n, nread, Number(offset))),
      fd_pwrite: (fd: number, iovs: number, n: number, offset: bigint, nwritten: number) =>
        this.guard(() => this.writev(fd, iovs, n, nwritten, Number(offset))),
      fd_prestat_get: (fd: number, ptr: number) => this.guard(() => this.prestat(fd, ptr)),
      fd_prestat_dir_name: (fd: number, ptr: number, len: number) =>
        this.guard(() => this.prestatName(fd, ptr, len)),
      fd_read: (fd: number, iovs: number, n: number, nread: number) =>
        this.guard(this.readv(fd, iovs, n, nread)),
      fd_readdir: (fd: number, buf: number, len: number, cookie: bigint, used: number) =>
        this.guard(this.readdir(fd, buf, len, Number(cookie), used)),
      fd_renumber: () => ERRNO.ENOSYS,
      fd_seek: (fd: number, offset: bigint, whence: number, ptr: number) =>
        this.guard(() => this.seek(fd, Number(offset), whence, ptr)),
      fd_tell: (fd: number, ptr: number) => this.guard(() => this.seek(fd, 0, WHENCE_CUR, ptr)),
      fd_write: (fd: number, iovs: number, n: number, nwritten: number) =>
        this.guard(() => this.writev(fd, iovs, n, nwritten)),
      path_create_directory: (fd: number, ptr: number, len: number) =>
        this.guard(() => this.mkdir(this.pathAt(fd, ptr, len))),
      path_filestat_get: (fd: number, _flags: number, ptr: number, len: number, buf: number) =>
        this.guard(() => this.pathFilestat(this.pathAt(fd, ptr, len), buf)),
      path_filestat_set_times: () => ERRNO.ESUCCESS,
      path_link: () => ERRNO.ENOSYS,
      path_open: (
        fd: number,
        _dirflags: number,
        ptr: number,
        len: number,
        oflags: number,
        rights: bigint,
        _inheriting: bigint,
        fdflags: number,
        out: number,
      ) => this.guard(() => this.open(this.pathAt(fd, ptr, len), oflags, rights, fdflags, out)),
      path_readlink: (fd: number, ptr: number, len: number) =>
        this.guard(() => this.readlink(this.pathAt(fd, ptr, len))),
      path_remove_directory: (fd: number, ptr: number, len: number) =>
        this.guard(() => this.rmdir(this.pathAt(fd, ptr, len))),
      path_rename: (
        fd: number,
        ptr: number,
        len: number,
        fd2: number,
        ptr2: number,
        len2: number,
      ) => this.guard(() => this.rename(this.pathAt(fd, ptr, len), this.pathAt(fd2, ptr2, len2))),
      path_symlink: () => ERRNO.ENOSYS,
      path_unlink_file: (fd: number, ptr: number, len: number) =>
        this.guard(() => this.unlink(this.pathAt(fd, ptr, len))),
      poll_oneoff: (input: number, output: number, n: number, nevents: number) =>
        this.poll(input, output, n, nevents),
      proc_exit: (code: number) => {
        throw new WasiExit(code);
      },
      proc_raise: () => ERRNO.ENOSYS,
      random_get: (ptr: number, len: number) => {
        const bytes = this.bytes(ptr, len);
        for (let at = 0; at < len; at += 65536) {
          crypto.getRandomValues(
            bytes.subarray(at, Math.min(len, at + 65536)) as Uint8Array<ArrayBuffer>,
          );
        }
        return ERRNO.ESUCCESS;
      },
      sched_yield: () => ERRNO.ESUCCESS,
      sock_accept: () => ERRNO.ENOSYS,
      sock_recv: () => ERRNO.ENOSYS,
      sock_send: () => ERRNO.ENOSYS,
      sock_shutdown: () => ERRNO.ENOSYS,
    };
  }

  // --- memory --------------------------------------------------------------------------------

  private view(): DataView {
    if (!this.memory) throw new Error("WASI host: memory not set");
    return new DataView(this.memory.buffer);
  }

  private bytes(ptr: number, len: number): Uint8Array {
    if (!this.memory) throw new Error("WASI host: memory not set");
    return new Uint8Array(this.memory.buffer, ptr, len);
  }

  private text(ptr: number, len: number): string {
    return new TextDecoder().decode(this.bytes(ptr, len).slice());
  }

  private writeStrings(list: Uint8Array[], ptrs: number, buf: number): number {
    let at = buf;
    list.forEach((s, i) => {
      this.view().setUint32(ptrs + i * 4, at, true);
      this.bytes(at, s.length).set(s);
      at += s.length;
    });
    return ERRNO.ESUCCESS;
  }

  private writeSizes(list: Uint8Array[], count: number, size: number): number {
    this.view().setUint32(count, list.length, true);
    this.view().setUint32(
      size,
      list.reduce((n, s) => n + s.length, 0),
      true,
    );
    return ERRNO.ESUCCESS;
  }

  /** The `{buf, len}` pairs of an iovec array. */
  private iovecs(iovs: number, n: number): [number, number][] {
    const view = this.view();
    const out: [number, number][] = [];
    for (let i = 0; i < n; i++) {
      out.push([view.getUint32(iovs + i * 8, true), view.getUint32(iovs + i * 8 + 4, true)]);
    }
    return out;
  }

  // --- errors --------------------------------------------------------------------------------

  /** Runs an operation and turns its failure into a WASI errno; `proc_exit` passes through. */
  private guard(
    op:
      | Generator<unknown, number | undefined, unknown>
      | (() => number | Generator<unknown, number | undefined, unknown>),
  ): Maybe<number> {
    const fail = (error: unknown): number => {
      if (error instanceof WasiExit) throw error;
      // A programming error in the host stops the run; anything else from the capability is a
      // file-system failure the guest sees (EIO when it carries no code).
      if (
        error instanceof TypeError ||
        error instanceof RangeError ||
        error instanceof ReferenceError
      ) {
        throw error;
      }
      return ERRNO[codeOf(error)];
    };
    try {
      // A thunk computes its arguments (a path, a descriptor) inside this try, so a bad one is an
      // errno for the guest, not an exception out of the import.
      const started = typeof op === "function" ? op() : op;
      const result = typeof started === "number" ? started : drive(started);
      if (isPromise<number | undefined>(result)) {
        return result.then((r) => r ?? ERRNO.ESUCCESS, fail);
      }
      return (result as number | undefined) ?? ERRNO.ESUCCESS;
    } catch (error) {
      return fail(error);
    }
  }

  // --- descriptors ---------------------------------------------------------------------------

  private fd(fd: number): Fd {
    const entry = this.fds.get(fd);
    if (!entry) throw new FsError("EBADF");
    return entry;
  }

  private file(fd: number): FileFd {
    const entry = this.fd(fd);
    if (entry.kind === "dir") throw new FsError("EISDIR");
    if (entry.kind !== "file") throw new FsError("ESPIPE");
    return entry;
  }

  /** The guest path `ptr`/`len` names, relative to directory `fd`. */
  private pathAt(fd: number, ptr: number, len: number): string {
    const dir = this.fd(fd);
    if (dir.kind !== "dir") throw new FsError("ENOTDIR");
    return normalisePath(this.text(ptr, len), dir.path);
  }

  private prestat(fd: number, ptr: number): number {
    const entry = this.fd(fd);
    if (entry.kind !== "dir" || entry.preopen === undefined) return ERRNO.EBADF;
    const view = this.view();
    view.setUint8(ptr, 0);
    view.setUint32(ptr + 4, encoder.encode(entry.preopen).length, true);
    return ERRNO.ESUCCESS;
  }

  private prestatName(fd: number, ptr: number, len: number): number {
    const entry = this.fd(fd);
    if (entry.kind !== "dir" || entry.preopen === undefined) return ERRNO.EBADF;
    this.bytes(ptr, len).set(encoder.encode(entry.preopen).subarray(0, len));
    return ERRNO.ESUCCESS;
  }

  private fdstat(fd: number, ptr: number): number {
    const entry = this.fd(fd);
    const view = this.view();
    const type =
      entry.kind === "dir"
        ? FILETYPE_DIRECTORY
        : entry.kind === "file"
          ? FILETYPE_REGULAR_FILE
          : FILETYPE_CHARACTER_DEVICE;
    view.setUint8(ptr, type);
    view.setUint16(ptr + 2, entry.kind === "file" && entry.append ? FDFLAGS_APPEND : 0, true);
    view.setBigUint64(ptr + 8, ALL_RIGHTS, true);
    view.setBigUint64(ptr + 16, ALL_RIGHTS, true);
    return ERRNO.ESUCCESS;
  }

  private writeFilestat(ptr: number, type: number, size: number, mtimeMs: number): void {
    const view = this.view();
    const ns = BigInt(Math.round(mtimeMs)) * 1_000_000n;
    view.setBigUint64(ptr, 0n, true);
    view.setBigUint64(ptr + 8, 0n, true);
    view.setUint8(ptr + 16, type);
    view.setBigUint64(ptr + 24, 1n, true);
    view.setBigUint64(ptr + 32, BigInt(size), true);
    view.setBigUint64(ptr + 40, ns, true);
    view.setBigUint64(ptr + 48, ns, true);
    view.setBigUint64(ptr + 56, ns, true);
  }

  private fdFilestat(fd: number, ptr: number): number {
    const entry = this.fd(fd);
    if (entry.kind === "file") {
      this.writeFilestat(ptr, FILETYPE_REGULAR_FILE, entry.size, entry.stat.mtimeMs);
    } else if (entry.kind === "dir") {
      this.writeFilestat(ptr, FILETYPE_DIRECTORY, 0, 0);
    } else {
      this.writeFilestat(ptr, FILETYPE_CHARACTER_DEVICE, 0, 0);
    }
    return ERRNO.ESUCCESS;
  }

  private *pathFilestat(path: string, ptr: number): Generator<unknown, number> {
    const stat = yield* wait(this.fs.stat(path));
    if (!stat) return ERRNO.ENOENT;
    this.writeFilestat(
      ptr,
      stat.kind === "directory" ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE,
      stat.size,
      stat.mtimeMs,
    );
    return ERRNO.ESUCCESS;
  }

  // --- open and close ------------------------------------------------------------------------

  private *open(
    path: string,
    oflags: number,
    rights: bigint,
    fdflags: number,
    out: number,
  ): Generator<unknown, number> {
    const stat = yield* wait(this.fs.stat(path));
    const create = (oflags & OFLAGS_CREAT) !== 0;
    if (stat && create && oflags & OFLAGS_EXCL) return ERRNO.EEXIST;
    if (!stat && !create) return ERRNO.ENOENT;
    if (stat?.kind === "directory") {
      if (oflags & (OFLAGS_TRUNC | OFLAGS_CREAT)) return ERRNO.EISDIR;
      return this.allocate({ kind: "dir", path }, out);
    }
    if (oflags & OFLAGS_DIRECTORY) return stat ? ERRNO.ENOTDIR : ERRNO.ENOENT;

    const writable = create || (oflags & OFLAGS_TRUNC) !== 0 || (rights & RIGHTS_FD_WRITE) !== 0n;
    const readable = (rights & RIGHTS_FD_READ) !== 0n || !writable;
    const append = (fdflags & FDFLAGS_APPEND) !== 0;
    const entry: FileFd = {
      kind: "file",
      path,
      offset: 0,
      append,
      stat: stat ?? { kind: "file", size: 0, mtimeMs: Date.now() },
      size: stat?.size ?? 0,
      dirty: false,
    };
    if (writable) {
      // A read-only mount refuses at open, as POSIX does, not when the file is written back.
      this.fs.assertWritable?.(path);
      if (!stat) {
        const parent = yield* wait(this.fs.stat(parentOf(path)));
        if (!parent) return ERRNO.ENOENT;
        if (parent.kind !== "directory") return ERRNO.ENOTDIR;
      }
      if (stat && !(oflags & OFLAGS_TRUNC)) {
        entry.buffer = yield* wait(this.fs.read(path, 0, stat.size));
        entry.size = entry.buffer.length;
      } else {
        entry.buffer = new Uint8Array(0);
        entry.size = 0;
      }
      // A new or truncated file exists from now on, as on POSIX: the capability decides here.
      if (!stat || oflags & OFLAGS_TRUNC) {
        yield* wait(this.fs.writeFile(path, entry.buffer));
      }
    } else if (!readable) {
      return ERRNO.EINVAL;
    }
    return this.allocate(entry, out);
  }

  private allocate(entry: Fd, out: number): number {
    const fd = this.nextFd++;
    this.fds.set(fd, entry);
    this.view().setUint32(out, fd, true);
    return ERRNO.ESUCCESS;
  }

  private *flush(entry: FileFd): Generator<unknown, void> {
    if (!entry.buffer || !entry.dirty) return;
    entry.dirty = false;
    yield* wait(this.fs.writeFile(entry.path, entry.buffer.slice(0, entry.size)));
  }

  private *close(fd: number): Generator<unknown, number> {
    const entry = this.fd(fd);
    this.fds.delete(fd);
    if (entry.kind === "file") yield* this.flush(entry);
    return ERRNO.ESUCCESS;
  }

  private *sync(fd: number): Generator<unknown, number> {
    const entry = this.fd(fd);
    if (entry.kind === "file") yield* this.flush(entry);
    return ERRNO.ESUCCESS;
  }

  // --- reading and writing -------------------------------------------------------------------

  private *readv(
    fd: number,
    iovs: number,
    n: number,
    nread: number,
    at?: number,
  ): Generator<unknown, number> {
    const entry = this.fd(fd);
    const vectors = this.iovecs(iovs, n);
    const wanted = vectors.reduce((sum, [, len]) => sum + len, 0);
    let data: Uint8Array;
    if (entry.kind === "stdin") {
      data = this.stdin.subarray(this.stdinOffset, this.stdinOffset + wanted);
      this.stdinOffset += data.length;
    } else if (entry.kind === "file") {
      const offset = at ?? entry.offset;
      if (entry.buffer) {
        data = entry.buffer.subarray(offset, Math.min(entry.size, offset + wanted));
      } else {
        data = yield* wait(this.fs.read(entry.path, offset, wanted));
      }
      if (at === undefined) entry.offset += data.length;
    } else if (entry.kind === "dir") {
      return ERRNO.EISDIR;
    } else {
      return ERRNO.EBADF;
    }
    // The guest's memory may have grown while it waited: views are taken now.
    let copied = 0;
    for (const [buf, len] of vectors) {
      if (copied >= data.length) break;
      const part = data.subarray(copied, copied + len);
      this.bytes(buf, part.length).set(part);
      copied += part.length;
    }
    this.view().setUint32(nread, copied, true);
    return ERRNO.ESUCCESS;
  }

  private writev(fd: number, iovs: number, n: number, nwritten: number, at?: number): number {
    const entry = this.fd(fd);
    const vectors = this.iovecs(iovs, n);
    let written = 0;
    if (entry.kind === "stdout" || entry.kind === "stderr") {
      for (const [buf, len] of vectors) {
        this.out[entry.kind].push(this.bytes(buf, len));
        written += len;
      }
    } else if (entry.kind === "file") {
      if (!entry.buffer) return ERRNO.EBADF;
      let offset = at ?? (entry.append ? entry.size : entry.offset);
      for (const [buf, len] of vectors) {
        if (offset + len > this.maxFileBytes) throw new FsError("EFBIG", entry.path);
        entry.buffer = ensure(entry.buffer, offset + len, this.maxFileBytes);
        entry.buffer.set(this.bytes(buf, len), offset);
        offset += len;
        written += len;
        if (offset > entry.size) entry.size = offset;
      }
      if (at === undefined) entry.offset = offset;
      entry.dirty = true;
    } else {
      return ERRNO.EBADF;
    }
    this.view().setUint32(nwritten, written, true);
    return ERRNO.ESUCCESS;
  }

  private seek(fd: number, offset: number, whence: number, ptr: number): number {
    const entry = this.file(fd);
    const base =
      whence === WHENCE_SET
        ? 0
        : whence === WHENCE_CUR
          ? entry.offset
          : whence === WHENCE_END
            ? entry.size
            : NaN;
    const next = base + offset;
    if (!(next >= 0)) return ERRNO.EINVAL;
    entry.offset = next;
    this.view().setBigUint64(ptr, BigInt(next), true);
    return ERRNO.ESUCCESS;
  }

  private setSize(fd: number, size: number): number {
    const entry = this.file(fd);
    if (!entry.buffer) return ERRNO.EBADF;
    if (size > this.maxFileBytes) throw new FsError("EFBIG", entry.path);
    entry.buffer = ensure(entry.buffer, size, this.maxFileBytes);
    if (size < entry.size) entry.buffer.fill(0, size, entry.size);
    entry.size = size;
    entry.dirty = true;
    return ERRNO.ESUCCESS;
  }

  // --- directories ---------------------------------------------------------------------------

  private *readdir(
    fd: number,
    buf: number,
    len: number,
    cookie: number,
    used: number,
  ): Generator<unknown, number> {
    const entry = this.fd(fd);
    if (entry.kind !== "dir") return ERRNO.ENOTDIR;
    if (cookie === 0 || !entry.entries) entry.entries = yield* wait(this.fs.readdir(entry.path));
    const view = this.view();
    let at = 0;
    for (let i = cookie; i < entry.entries.length; i++) {
      const item = entry.entries[i] as DirEntry;
      const name = encoder.encode(item.name);
      const header = new Uint8Array(24);
      const headerView = new DataView(header.buffer);
      headerView.setBigUint64(0, BigInt(i + 1), true);
      headerView.setBigUint64(8, BigInt(i + 1), true);
      headerView.setUint32(16, name.length, true);
      headerView.setUint8(
        20,
        item.kind === "directory" ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE,
      );
      const record = new Uint8Array(24 + name.length);
      record.set(header);
      record.set(name, 24);
      // A record that doesn't fit is cut: the guest sees a full buffer and asks again from here.
      const room = Math.min(record.length, len - at);
      this.bytes(buf + at, room).set(record.subarray(0, room));
      at += room;
      if (at >= len) break;
    }
    view.setUint32(used, at, true);
    return ERRNO.ESUCCESS;
  }

  private *mkdir(path: string): Generator<unknown, number> {
    const stat = yield* wait(this.fs.stat(path));
    if (stat) return ERRNO.EEXIST;
    const parent = yield* wait(this.fs.stat(parentOf(path)));
    if (!parent) return ERRNO.ENOENT;
    if (parent.kind !== "directory") return ERRNO.ENOTDIR;
    yield* wait(this.fs.mkdir(path));
    return ERRNO.ESUCCESS;
  }

  private *rmdir(path: string): Generator<unknown, number> {
    const stat = yield* wait(this.fs.stat(path));
    if (!stat) return ERRNO.ENOENT;
    if (stat.kind !== "directory") return ERRNO.ENOTDIR;
    const entries = yield* wait(this.fs.readdir(path));
    if (entries.length > 0) return ERRNO.ENOTEMPTY;
    yield* wait(this.fs.remove(path));
    return ERRNO.ESUCCESS;
  }

  private *unlink(path: string): Generator<unknown, number> {
    const stat = yield* wait(this.fs.stat(path));
    if (!stat) return ERRNO.ENOENT;
    if (stat.kind === "directory") return ERRNO.EISDIR;
    yield* wait(this.fs.remove(path));
    return ERRNO.ESUCCESS;
  }

  private *rename(from: string, to: string): Generator<unknown, number> {
    const source = yield* wait(this.fs.stat(from));
    if (!source) return ERRNO.ENOENT;
    const target = yield* wait(this.fs.stat(to));
    if (target) {
      if (target.kind === "directory" && source.kind !== "directory") return ERRNO.EISDIR;
      if (target.kind !== "directory" && source.kind === "directory") return ERRNO.ENOTDIR;
      if (target.kind === "directory") {
        const entries = yield* wait(this.fs.readdir(to));
        if (entries.length > 0) return ERRNO.ENOTEMPTY;
      }
      yield* wait(this.fs.remove(to));
    }
    yield* wait(this.fs.rename(from, to));
    return ERRNO.ESUCCESS;
  }

  private *readlink(path: string): Generator<unknown, number> {
    const stat = yield* wait(this.fs.stat(path));
    return stat ? ERRNO.EINVAL : ERRNO.ENOENT;
  }

  // --- poll ----------------------------------------------------------------------------------

  /** Every subscription is ready at once: clocks don't sleep, and the guest has no sockets. */
  private poll(input: number, output: number, n: number, nevents: number): number {
    const view = this.view();
    for (let i = 0; i < n; i++) {
      const sub = input + i * 48;
      const event = output + i * 32;
      view.setBigUint64(event, view.getBigUint64(sub, true), true);
      view.setUint16(event + 8, ERRNO.ESUCCESS, true);
      view.setUint8(event + 10, view.getUint8(sub + 8));
    }
    view.setUint32(nevents, n, true);
    return ERRNO.ESUCCESS;
  }
}

class OutputBuffer {
  max = Number.POSITIVE_INFINITY;
  private readonly chunks: Uint8Array[] = [];
  private length = 0;

  push(chunk: Uint8Array): void {
    const room = this.max - this.length;
    if (room <= 0) return;
    const kept = chunk.slice(0, room);
    this.chunks.push(kept);
    this.length += kept.length;
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }
}

function ensure(buffer: Uint8Array, size: number, max: number): Uint8Array {
  if (buffer.length >= size) return buffer;
  const grown = new Uint8Array(Math.max(size, Math.min(max, Math.max(buffer.length * 2, 1024))));
  grown.set(buffer);
  return grown;
}
