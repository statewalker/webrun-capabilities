// Errors on the guest's file system. Every failure carries a POSIX code; the WASI host maps it
// to a WASI errno, and the QuickJS shim to a Node-style error. A capability refuses an operation
// by throwing an error whose `code` (or message prefix) is `EACCES` or `EPERM`, as the harness's
// gate does; that refusal reaches the guest unchanged.

export type FsCode =
  | "EACCES"
  | "EPERM"
  | "ENOENT"
  | "EEXIST"
  | "ENOTDIR"
  | "EISDIR"
  | "ENOTEMPTY"
  | "EROFS"
  | "EXDEV"
  | "EINVAL"
  | "EFBIG"
  | "EBADF"
  | "ESPIPE"
  | "ENOSYS"
  | "EIO";

const CODES: ReadonlySet<string> = new Set<FsCode>([
  "EACCES",
  "EPERM",
  "ENOENT",
  "EEXIST",
  "ENOTDIR",
  "EISDIR",
  "ENOTEMPTY",
  "EROFS",
  "EXDEV",
  "EINVAL",
  "EFBIG",
  "EBADF",
  "ESPIPE",
  "ENOSYS",
  "EIO",
]);

export class FsError extends Error {
  constructor(
    readonly code: FsCode,
    path?: string,
  ) {
    super(path === undefined ? code : `${code}: '${path}'`);
    this.name = "FsError";
  }
}

/** The POSIX code of an error thrown by a FilesApi (or by this package); `EIO` when it has none. */
export function codeOf(error: unknown): FsCode {
  if (error instanceof FsError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && CODES.has(code)) return code as FsCode;
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message === "string") {
    const prefix = /^([A-Z]+)\b/.exec(message)?.[1];
    if (prefix && CODES.has(prefix)) return prefix as FsCode;
  }
  return "EIO";
}
