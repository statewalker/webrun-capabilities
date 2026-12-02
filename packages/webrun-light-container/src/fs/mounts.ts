// The guest's file tree, built from what the caller mounts: one backend per mount, reached per
// operation (`LiveFs`) or copied in (`SnapshotFs`, written back after the run), plus the host's
// own read-only files. Shared by every engine.
import type { FilesCapability } from "./files-capability.js";
import type { GuestFs } from "./guest-fs.js";
import { LiveFs } from "./live-fs.js";
import { MountedFs } from "./mounted-fs.js";
import { normalisePath } from "./paths.js";
import { SnapshotFs, type WriteBackError } from "./snapshot-fs.js";
import { StaticFs } from "./static-fs.js";

export interface Mount {
  /** Where the guest sees it. */
  path: string;
  files: FilesCapability;
  /** The folder of `files` mounted (default `/`). */
  root?: string;
  /** A layer: readable, every change refused with `EROFS`. */
  readOnly?: boolean;
}

/** Read-only files the host provides, mounted at `path` (a bootstrap module, say). */
export interface HostFiles {
  path: string;
  files: Record<string, string | Uint8Array>;
}

export interface GuestTree {
  fs: MountedFs;
  /** Every mount point, normalised. */
  mountPaths: string[];
  /** Copy-in only: writes the guest's changes back; returns what the capabilities refused. */
  writeBack(): Promise<WriteBackError[]>;
}

export async function buildGuestTree(
  mounts: Mount[],
  hostFiles: HostFiles[],
  perOperation: boolean,
): Promise<GuestTree> {
  const snapshots: SnapshotFs[] = [];
  const backends: { path: string; readOnly: boolean; fs: GuestFs }[] = await Promise.all(
    mounts.map(async (mount) => {
      let fs: GuestFs;
      if (perOperation) {
        fs = new LiveFs(mount.files, mount.root ?? "/");
      } else {
        const snapshot = await SnapshotFs.load(mount.files, mount.root ?? "/");
        // A layer is never written back.
        if (!mount.readOnly) snapshots.push(snapshot);
        fs = snapshot;
      }
      return { path: normalisePath(mount.path), readOnly: mount.readOnly === true, fs };
    }),
  );
  for (const set of hostFiles) {
    backends.push({ path: normalisePath(set.path), readOnly: true, fs: new StaticFs(set.files) });
  }
  return {
    fs: new MountedFs(backends),
    mountPaths: backends.map((b) => b.path),
    async writeBack() {
      const errors: WriteBackError[] = [];
      for (const snapshot of snapshots) errors.push(...(await snapshot.writeBack()));
      return errors;
    },
  };
}
