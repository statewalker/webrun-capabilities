import type { Maybe } from "./maybe.js";

export type EntryKind = "file" | "directory";

export interface EntryStat {
  kind: EntryKind;
  /** Bytes; 0 for a directory. */
  size: number;
  /** Milliseconds since the epoch; 0 when the storage doesn't know. */
  mtimeMs: number;
}

export interface DirEntry {
  name: string;
  kind: EntryKind;
}

/**
 * The file operations a guest engine needs, on absolute normalised paths. Each one is one
 * operation on the capability behind it (one FilesApi call, or more where FilesApi needs them:
 * a removal checks the directory is empty first). Failures throw `FsError` or the capability's
 * own error (a refusal is `EACCES`). Results are plain values on the copy-in path and promises on
 * the per-operation path.
 */
export interface GuestFs {
  stat(path: string): Maybe<EntryStat | undefined>;
  readdir(path: string): Maybe<DirEntry[]>;
  /** Bytes from `offset`, at most `length` (fewer at the end of the file). */
  read(path: string, offset: number, length: number): Maybe<Uint8Array>;
  /** Replaces the file's content, creating it. The parent must exist. */
  writeFile(path: string, data: Uint8Array): Maybe<void>;
  /** Creates one directory; its parent must exist. */
  mkdir(path: string): Maybe<void>;
  /** Removes a file, or an empty directory. */
  remove(path: string): Maybe<void>;
  rename(from: string, to: string): Maybe<void>;
  /** Throws (`EROFS`) when `path` may not be changed; lets an engine refuse at open. */
  assertWritable?(path: string): void;
}
