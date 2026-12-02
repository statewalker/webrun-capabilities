// The file capability a light container is given: the part of `@statewalker/webrun-files`'
// `FilesApi` it uses, declared structurally so the package depends on no other package (it stays
// at layer 0). Every `FilesApi` is one.

export type FileKind = "file" | "directory";

export type FilesCapabilityStats =
  | { kind: "file"; size: number; lastModified: number }
  | { kind: "directory" };

export type FilesCapabilityEntry = FilesCapabilityStats & { name: string; path: string };

export interface FilesCapability {
  read(path: string, options?: { start?: number; length?: number }): AsyncIterable<Uint8Array>;
  write(path: string, content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<void>;
  mkdir(path: string): Promise<void>;
  list(path: string, options?: { recursive?: boolean }): AsyncIterable<FilesCapabilityEntry>;
  stats(path: string): Promise<FilesCapabilityStats | undefined>;
  remove(path: string): Promise<boolean>;
  move(source: string, target: string): Promise<boolean>;
}
