import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Runtime, startRuntime } from "./container/harness.js";

const python = (code: string) => ["python", "-c", code];

// The `python-workers` engine (statewalker/statewalker-root#418): workerd's own Python (Pyodide,
// Python Workers) in the Worker Loader isolate instead of the caller's CPython for WASI. Its files
// are the same capabilities, called per operation (`run_sync` over JSPI); workerd only.
describe("createLightContainer with engine.python = PYTHON_WORKERS on workerd", () => {
  let runtime: Runtime;
  beforeAll(async () => {
    runtime = await startRuntime("workerd");
  }, 120_000);
  afterAll(async () => {
    await runtime?.close();
  });
  const run: Runtime["run"] = (scenario) =>
    runtime.run({ engines: ["python"], python: "python-workers", ...scenario });

  it("runs a script that reads and writes its files through the given capability", async () => {
    const answer = await run({
      files: { "/in.txt": "21" },
      argv: python(
        "import os; n = int(open('/in.txt').read()); os.makedirs('/out', exist_ok=True)\n" +
          "open('/out/answer.txt', 'w').write(str(n * 2)); print('done')",
      ),
    });
    expect(answer.error).toBeUndefined();
    expect(answer.result?.stderr).toBe("");
    expect(answer.result?.stdout).toBe("done\n");
    expect(answer.result?.exitCode).toBe(0);
    expect(answer.files["/out/answer.txt"]).toBe("42");
    expect(answer.calls).toContain("write /out/answer.txt");
  }, 120_000);

  it("turns a refusal from the capability into PermissionError, and a missing file into FileNotFoundError", async () => {
    const answer = await run({
      files: { "/ok.txt": "fine", "/secret.txt": "no" },
      denied: ["/secret.txt"],
      argv: python(
        "print(open('/ok.txt').read())\n" +
          "try:\n  open('/secret.txt').read()\nexcept PermissionError:\n  print('denied')\n" +
          "try:\n  open('/missing.txt')\nexcept FileNotFoundError:\n  print('missing')",
      ),
    });
    expect(answer.result?.stdout).toBe("fine\ndenied\nmissing\n");
    expect(answer.files["/secret.txt"]).toBe("no");
  }, 120_000);

  it("runs a script file relative to cwd, with its arguments, stdin and exit code", async () => {
    const answer = await run({
      files: {
        "/proj/main.py":
          "import sys, os\nprint(os.getcwd(), sys.argv[1:], sys.stdin.read().strip())\n" +
          "print(open('data.txt').read())\nsys.exit(3)\n",
        "/proj/data.txt": "local",
      },
      cwd: "/proj",
      stdin: "piped",
      argv: ["python", "main.py", "a", "b"],
    });
    expect(answer.result?.stdout).toBe("/proj ['a', 'b'] piped\nlocal\n");
    expect(answer.result?.exitCode).toBe(3);
  }, 120_000);

  it("lists, stats, renames and removes through the capability, and reports a traceback", async () => {
    const answer = await run({
      files: { "/d/a.txt": "1", "/d/b.txt": "22" },
      argv: python(
        "import os\nprint(sorted(os.listdir('/d')), os.path.getsize('/d/b.txt'), os.path.isdir('/d'))\n" +
          "os.rename('/d/a.txt', '/d/c.txt'); os.remove('/d/b.txt')\n" +
          "with open('/d/c.txt', 'a') as f: f.write('+')\n" +
          "print(sorted(e.name for e in os.scandir('/d')))\n" +
          "raise ValueError('boom')",
      ),
    });
    expect(answer.result?.stdout).toBe("['a.txt', 'b.txt'] 2 True\n['c.txt']\n");
    expect(answer.result?.stderr).toContain("ValueError: boom");
    expect(answer.result?.exitCode).toBe(1);
    expect(answer.files).toEqual({ "/d/c.txt": "1+" });
  }, 120_000);

  it("serves read-only layers and refuses writes to them", async () => {
    const answer = await run({
      layer: { "/greet.py": "def hello():\n  return 'hi from a layer'\n" },
      argv: python(
        "import sys; sys.path.insert(0, '/layers/lib'); import greet; print(greet.hello())\n" +
          "try:\n  open('/layers/lib/greet.py', 'w').write('x')\nexcept OSError as e:\n  import errno; print('refused', e.errno == errno.EROFS)",
      ),
    });
    expect(answer.result?.stderr).toBe("");
    expect(answer.result?.stdout).toBe("hi from a layer\nrefused True\n");
  }, 120_000);

  it("keeps root and read-only limits out of the script's reach: the parent enforces them", async () => {
    // The guest's routing runs in the script's own interpreter, so a hostile script can take the
    // raw wires from it; what they reach must already be rooted and read-only.
    const answer = await run({
      files: { "/project/mine.txt": "mine", "/other/secret.txt": "not yours" },
      root: "/project",
      layer: { "/greet.py": "x = 1\n" },
      argv: python(
        [
          "import gc, errno",
          "from pyodide.ffi import run_sync, to_js",
          "fs = [o for o in gc.get_objects() if type(o).__name__ == '_Mounts'][0]",
          "wires = {m[0]: m[3] for m in fs.mounts}",
          "for label, call in [",
          "    ('layer', lambda: wires['/layers/lib']['write']('/greet.py', to_js(b'pwned'))),",
          "    ('outside', lambda: bytes(run_sync(wires['/']['read']('/../other/secret.txt', 0, 100)).to_py())),",
          "    ('raw', lambda: bytes(run_sync(wires['/']['read']('/other/secret.txt', 0, 100)).to_py())),",
          "]:",
          "    try:",
          "        r = call()",
          "        if label == 'layer': run_sync(r)",
          "        print(label, 'reached', r)",
          "    except Exception as e:",
          "        print(label, 'refused', 'EROFS' if 'EROFS' in str(e) else type(e).__name__)",
          "fs.mounts[:] = [(p, '/', False, f) for p, _, _, f in fs.mounts]",
          "try:",
          "    open('/layers/lib/greet.py', 'w').write('pwned')",
          "    print('open reached')",
          "except OSError as e:",
          "    print('open refused', e.errno == errno.EROFS)",
        ].join("\n"),
      ),
    });
    expect(answer.result?.stdout).not.toContain("not yours");
    expect(answer.result?.stdout).toContain("layer refused EROFS");
    expect(answer.result?.stdout).toContain("open refused True");
    expect(answer.layerFiles).toEqual({ "/greet.py": "x = 1\n" });
    expect(answer.files["/other/secret.txt"]).toBe("not yours");
    expect(answer.calls.filter((c) => c.endsWith(" /other/secret.txt"))).toEqual([]);
  }, 120_000);

  it("runs two commands of one container one after the other: neither sees the other's output or files", async () => {
    // One Pyodide interpreter serves the container; a run patches its globals while it waits on
    // file calls, so a second run at the same time waits its turn.
    const loop = (name: string) =>
      python(
        `for i in range(20):\n  open('/${name}.txt', 'a').write(str(i))\n  print('${name}', i)`,
      );
    const answer = await run({ argv: loop("a"), alongside: loop("b") });
    expect(answer.result?.stdout).toBe(Array.from({ length: 20 }, (_, i) => `a ${i}\n`).join(""));
    expect(answer.alongside?.stdout).toBe(
      Array.from({ length: 20 }, (_, i) => `b ${i}\n`).join(""),
    );
    const digits = Array.from({ length: 20 }, (_, i) => i).join("");
    expect(answer.files).toEqual({ "/a.txt": digits, "/b.txt": digits });
  }, 120_000);

  it("reaches nothing it was not given: no env bindings, no network", async () => {
    const answer = await run({ inspect: true });
    expect(answer.report?.env).toEqual([]);
    expect(answer.report?.network).toMatch(/^refused/);
  }, 120_000);
});
