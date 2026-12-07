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

  it("reaches nothing it was not given: no env bindings, no network", async () => {
    const answer = await run({ inspect: true });
    expect(answer.report?.env).toEqual([]);
    expect(answer.report?.network).toMatch(/^refused/);
  }, 120_000);
});
