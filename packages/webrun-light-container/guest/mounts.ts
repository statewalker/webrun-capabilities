// The mounts as a guest gets them: each one's files call back into the parent.

import { filesFromWire, type MountWire } from "../src/container/wire.js";
import type { Mount } from "../src/fs/mounts.js";

export function mountsFromWire(mounts: MountWire[]): Mount[] {
  return mounts.map((mount) => ({
    path: mount.path,
    files: filesFromWire(mount.files),
    ...(mount.root !== undefined ? { root: mount.root } : {}),
    ...(mount.readOnly ? { readOnly: true } : {}),
  }));
}
