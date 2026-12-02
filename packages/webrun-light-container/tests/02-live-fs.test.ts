import { describe, expect, it } from "vitest";
import { LiveFs } from "../src/fs/live-fs.js";
import { MountedFs } from "../src/fs/mounted-fs.js";
import { gated, memFiles, readText } from "./helpers.js";

// The per-operation backend, driven directly (the WASI host waits on it through JSPI): each guest
// operation is one call on the capability, and the capability's refusal reaches the caller.
describe("LiveFs: one FilesApi call per guest operation", () => {
  it("stats, lists, reads a range, writes, renames and removes through the FilesApi", async () => {
    const store = await memFiles({ "/p/a.txt": "abcdef" });
    const files = gated(store, () => false);
    const fs = new LiveFs(files, "/p");

    expect(await fs.stat("/a.txt")).toMatchObject({ kind: "file", size: 6 });
    expect(await fs.readdir("/")).toEqual([{ name: "a.txt", kind: "file" }]);
    expect(new TextDecoder().decode(await fs.read("/a.txt", 2, 3))).toBe("cde");
    await fs.writeFile("/b.txt", new TextEncoder().encode("b"));
    await fs.rename("/b.txt", "/c.txt");
    await fs.remove("/a.txt");

    expect(files.calls).toEqual([
      "stats /p/a.txt",
      "list /p",
      "read /p/a.txt",
      "write /p/b.txt",
      "move /p/b.txt",
      "move /p/c.txt",
      "remove /p/a.txt",
    ]);
    expect(await store.exists("/p/c.txt")).toBe(true);
    expect(await store.exists("/p/a.txt")).toBe(false);
  });

  it("hands out copies: changing what it read never changes the capability's files", async () => {
    const store = await memFiles({ "/a.txt": "old" });
    const fs = new LiveFs(store);
    const bytes = await fs.read("/a.txt", 0, 3);
    bytes.set(new TextEncoder().encode("new"));
    expect(await readText(store, "/a.txt")).toBe("old");
  });

  it("passes the capability's refusal on unchanged", async () => {
    const files = gated(await memFiles({ "/s.txt": "x" }), (p) => p === "/s.txt");
    const fs = new LiveFs(files);
    await expect(fs.read("/s.txt", 0, 1)).rejects.toMatchObject({ code: "EACCES" });
    await expect(fs.stat("/s.txt")).rejects.toMatchObject({ code: "EACCES" });
  });
});

describe("MountedFs: the guest sees only its mounts", () => {
  it("refuses changes to a read-only mount and to mount points, and renames across mounts", async () => {
    const fs = new MountedFs([
      { path: "/", readOnly: false, fs: new LiveFs(await memFiles()) },
      { path: "/layer", readOnly: true, fs: new LiveFs(await memFiles({ "/x": "x" })) },
    ]);
    expect(() => fs.writeFile("/layer/y", new Uint8Array())).toThrow(/EROFS/);
    expect(() => fs.remove("/layer")).toThrow(/EROFS/);
    expect(() => fs.rename("/a", "/layer/a")).toThrow(/EROFS/);
    expect(await fs.readdir("/")).toEqual([{ name: "layer", kind: "directory" }]);
    expect(await fs.stat("/layer")).toMatchObject({ kind: "directory" });
  });

  it("shows the folders leading to a deep mount point", async () => {
    const fs = new MountedFs([
      { path: "/layers/py/lib", readOnly: true, fs: new LiveFs(await memFiles({ "/m.py": "" })) },
    ]);
    expect(await fs.readdir("/")).toEqual([{ name: "layers", kind: "directory" }]);
    expect(await fs.readdir("/layers/py")).toEqual([{ name: "lib", kind: "directory" }]);
    expect(await fs.readdir("/layers/py/lib")).toEqual([{ name: "m.py", kind: "file" }]);
    expect(fs.stat("/elsewhere")).toBeUndefined();
  });
});
