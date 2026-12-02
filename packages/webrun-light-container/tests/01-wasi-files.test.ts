import { describe, expect, it } from "vitest";
import { type FilesMode, hasJspi, runPython, runWasi } from "../src/index.js";
import { gated, memFiles, pythonModule, readText } from "./helpers.js";

const python = (code: string) => ["python", "-c", code];

// Every behaviour runs once per file mode this runtime has: copy-in everywhere, per operation
// where JSPI exists (Node 24 with --experimental-wasm-jspi, see vitest.config.ts; workerd).
const modes = (hasJspi() ? ["copy", "per-operation"] : ["copy"]) as FilesMode[];

describe.each(modes)("runWasi with CPython for WASI, files %s", (mode) => {
  it("runs the interpreter and reports its exit code and output", async () => {
    const files = await memFiles();
    const run = await runWasi({
      module: pythonModule(),
      args: python("import sys; print('hello', 6 * 7); sys.exit(3)"),
      mounts: [{ path: "/", files }],
      files: mode,
    });
    expect(run.stdout).toBe("hello 42\n");
    expect(run.exitCode).toBe(3);
  });

  it("reads and writes files under its mount, through the given FilesApi", async () => {
    const files = await memFiles({ "/in.json": '{"n": 21}' });
    const run = await runWasi({
      module: pythonModule(),
      args: python(
        "import json; n = json.load(open('/in.json'))['n']\n" +
          "import os; os.makedirs('/out/deep', exist_ok=True)\n" +
          "open('/out/deep/answer.txt', 'w').write(str(n * 2))\n" +
          "print(sorted(os.listdir('/')))",
      ),
      mounts: [{ path: "/", files }],
      files: mode,
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("['in.json', 'out']\n");
    expect(await readText(files, "/out/deep/answer.txt")).toBe("42");
  });

  it("removes and renames files through the FilesApi", async () => {
    const files = await memFiles({ "/a.txt": "a", "/b.txt": "b" });
    const run = await runWasi({
      module: pythonModule(),
      args: python("import os; os.remove('/a.txt'); os.rename('/b.txt', '/c.txt')"),
      mounts: [{ path: "/", files }],
      files: mode,
    });
    expect(run.stderr).toBe("");
    expect(await files.exists("/a.txt")).toBe(false);
    expect(await files.exists("/b.txt")).toBe(false);
    expect(await readText(files, "/c.txt")).toBe("b");
  });

  it("resolves relative paths against cwd", async () => {
    const files = await memFiles({ "/project/data.txt": "from cwd" });
    const run = await runPython({
      module: pythonModule(),
      args: python("import os; print(os.getcwd(), open('data.txt').read())"),
      mounts: [{ path: "/", files }],
      files: mode,
      cwd: "/project",
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("/project from cwd\n");
  });

  it("turns a refusal from the FilesApi into PermissionError", async () => {
    const files = gated(
      await memFiles({ "/ok.txt": "fine", "/secret.txt": "no" }),
      (path) => path === "/secret.txt",
    );
    const run = await runWasi({
      module: pythonModule(),
      args: python(
        "print(open('/ok.txt').read())\n" +
          "try:\n  open('/secret.txt').read()\nexcept PermissionError as e:\n  import errno; print('denied', e.errno == errno.EACCES)",
      ),
      mounts: [{ path: "/", files }],
      files: mode,
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("fine\ndenied True\n");
  });

  it("reports a refused write-back without losing the allowed changes", async () => {
    const store = await memFiles();
    const files = gated(store, (path) => path === "/locked.txt");
    const run = await runWasi({
      module: pythonModule(),
      args: python(
        "try:\n  open('/locked.txt', 'w').write('x')\nexcept PermissionError:\n  print('refused')\n" +
          "open('/free.txt', 'w').write('y')",
      ),
      mounts: [{ path: "/", files }],
      files: mode,
    });
    expect(await readText(store, "/free.txt")).toBe("y");
    expect(await store.exists("/locked.txt")).toBe(false);
    if (mode === "per-operation") {
      // Per operation, the script itself sees the refusal.
      expect(run.stdout).toBe("refused\n");
    } else {
      expect(run.writeBackErrors).toEqual([{ path: "/locked.txt", code: "EACCES" }]);
    }
  });

  it("serves extra read-only mounts (layers) and refuses writes to them", async () => {
    const files = await memFiles();
    const layer = await memFiles({ "/greet.py": "def hello():\n  return 'hi from a layer'\n" });
    const run = await runWasi({
      module: pythonModule(),
      args: python(
        "import sys; sys.path.insert(0, '/layers/lib')\n" +
          "import greet; print(greet.hello())\n" +
          "try:\n  open('/layers/lib/greet.py', 'w').write('x')\nexcept OSError as e:\n  import errno; print('refused', e.errno == errno.EROFS)",
      ),
      mounts: [
        { path: "/", files },
        { path: "/layers/lib", files: layer, readOnly: true },
      ],
      files: mode,
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("hi from a layer\nrefused True\n");
    expect(await readText(layer, "/greet.py")).toContain("hi from a layer");
  });

  it("sees only what is mounted", async () => {
    const files = await memFiles({ "/project/a.txt": "a", "/other/b.txt": "b" });
    const run = await runWasi({
      module: pythonModule(),
      args: python("import os; print(sorted(os.listdir('/')))"),
      mounts: [{ path: "/", files, root: "/project" }],
      files: mode,
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("['a.txt']\n");
  });

  it("passes environment variables and stdin", async () => {
    const files = await memFiles();
    const run = await runWasi({
      module: pythonModule(),
      args: python("import os, sys; print(os.environ['GREETING'], sys.stdin.read())"),
      mounts: [{ path: "/", files }],
      files: mode,
      env: { GREETING: "hello" },
      stdin: new TextEncoder().encode("from stdin"),
    });
    expect(run.stdout).toBe("hello from stdin\n");
  });

  it("gives the guest an errno for a bad directory descriptor, not a host crash", async () => {
    const files = await memFiles({ "/a.txt": "a" });
    const run = await runWasi({
      module: pythonModule(),
      args: python(
        "import os; fd = os.open('/a.txt', os.O_RDONLY)\n" +
          "try:\n  os.stat('x', dir_fd=fd)\nexcept NotADirectoryError:\n  print('not a directory')",
      ),
      mounts: [{ path: "/", files }],
      files: mode,
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("not a directory\n");
  });

  it("refuses to open a layer's file for writing, at open", async () => {
    const files = await memFiles();
    const layer = await memFiles({ "/a.txt": "a" });
    const run = await runWasi({
      module: pythonModule(),
      args: python(
        "import errno\nfor m in ('a', 'r+'):\n  try:\n    open('/layer/a.txt', m)\n    print('opened', m)\n" +
          "  except OSError as e:\n    print('refused', m, e.errno == errno.EROFS)",
      ),
      mounts: [
        { path: "/", files },
        { path: "/layer", files: layer, readOnly: true },
      ],
      files: mode,
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("refused a True\nrefused r+ True\n");
  });

  it("reports a write refused when files are flushed at exit, keeping the run's result", async () => {
    const store = await memFiles({ "/locked.txt": "old" });
    // Readable, but every write refused: the refusal comes when the dirty file is written back.
    const files = Object.assign(Object.create(store), {
      write: async (path: string, content: Iterable<Uint8Array>) => {
        if (path === "/locked.txt")
          throw Object.assign(new Error("EACCES: no writes"), { code: "EACCES" });
        return store.write(path, content);
      },
    }) as typeof store;
    const run = await runWasi({
      module: pythonModule(),
      args: python(
        "import os; fd = os.open('/locked.txt', os.O_WRONLY); os.write(fd, b'new')\n" +
          "print('done', flush=True); os._exit(4)",
      ),
      mounts: [{ path: "/", files }],
      files: mode,
    });
    expect(run.exitCode).toBe(4);
    expect(run.stdout).toBe("done\n");
    expect(run.writeBackErrors).toEqual([{ path: "/locked.txt", code: "EACCES" }]);
    expect(await readText(store, "/locked.txt")).toBe("old");
  });

  it("refuses a file larger than maxFileBytes with EFBIG", async () => {
    const files = await memFiles();
    const run = await runWasi({
      module: pythonModule(),
      args: python(
        "f = open('/big', 'wb'); f.seek(2**40)\n" +
          "try:\n  f.write(b'x'); f.flush()\nexcept OSError as e:\n  import errno; print('too big', e.errno == errno.EFBIG)",
      ),
      mounts: [{ path: "/", files }],
      files: mode,
      maxFileBytes: 1 << 20,
    });
    expect(run.stdout).toBe("too big True\n");
  });

  it("refuses to truncate a file past maxFileBytes with EFBIG", async () => {
    const files = await memFiles();
    const run = await runWasi({
      module: pythonModule(),
      args: python(
        "import os, errno; fd = os.open('/big', os.O_WRONLY | os.O_CREAT)\n" +
          "try:\n  os.ftruncate(fd, 2**40)\nexcept OSError as e:\n  print('too big', e.errno == errno.EFBIG)",
      ),
      mounts: [{ path: "/", files }],
      files: mode,
      maxFileBytes: 1 << 20,
    });
    expect(run.stdout).toBe("too big True\n");
  });

  it.runIf(!hasJspi())("refuses per-operation files where the runtime has no JSPI", async () => {
    const files = await memFiles();
    await expect(
      runWasi({
        module: pythonModule(),
        args: python("print(1)"),
        mounts: [{ path: "/", files }],
        files: "per-operation",
      }),
    ).rejects.toThrow(/JSPI/);
  });
});
