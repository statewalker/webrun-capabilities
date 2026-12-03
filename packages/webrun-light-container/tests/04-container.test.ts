import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Runtime, type RuntimeName, startRuntime } from "./container/harness.js";

const python = (code: string) => ["python", "-c", code];

// The light container in a Worker Loader isolate, on the runtimes it targets: cellb on Node
// (files copied in on Node 22, per operation where the isolate has JSPI) and workerd (JSPI: per
// operation).
describe.each(["cellb", "workerd"] as RuntimeName[])("createLightContainer on %s", (name) => {
  let runtime: Runtime;
  beforeAll(async () => {
    runtime = await startRuntime(name);
  }, 120_000);
  afterAll(async () => {
    await runtime?.close();
  });

  it("runs a script that reads and writes its files through the given capability", async () => {
    const answer = await runtime.run({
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
    expect(answer.result?.wallMs).toBeGreaterThanOrEqual(0);
  });

  it("turns a refusal from the capability into PermissionError", async () => {
    const answer = await runtime.run({
      files: { "/ok.txt": "fine", "/secret.txt": "no" },
      denied: ["/secret.txt"],
      argv: python(
        "print(open('/ok.txt').read())\n" +
          "try:\n  open('/secret.txt').read()\nexcept PermissionError:\n  print('denied')",
      ),
    });
    expect(answer.result?.stdout).toBe("fine\ndenied\n");
    expect(answer.files["/secret.txt"]).toBe("no");
  });

  it("serves read-only layers and refuses writes to them", async () => {
    const answer = await runtime.run({
      layer: { "/greet.py": "def hello():\n  return 'hi from a layer'\n" },
      argv: python(
        "import sys; sys.path.insert(0, '/layers/lib'); import greet; print(greet.hello())\n" +
          "try:\n  open('/layers/lib/greet.py', 'w').write('x')\nexcept OSError as e:\n  import errno; print('refused', e.errno == errno.EROFS)",
      ),
    });
    expect(answer.result?.stderr).toBe("");
    expect(answer.result?.stdout).toBe("hi from a layer\nrefused True\n");
  });

  it("passes cwd, env and stdin", async () => {
    const answer = await runtime.run({
      files: { "/project/data.txt": "from cwd" },
      cwd: "/project",
      env: { GREETING: "hello" },
      stdin: "from stdin",
      argv: python(
        "import os, sys; print(os.environ['GREETING'], open('data.txt').read(), sys.stdin.read())",
      ),
    });
    expect(answer.result?.stdout).toBe("hello from cwd from stdin\n");
  });

  it("gives the isolate no network and no binding the caller didn't pass", async () => {
    const answer = await runtime.run({ inspect: true });
    expect(answer.error).toBeUndefined();
    expect(answer.report?.env).toEqual([]);
    expect(answer.report?.network).toMatch(/^refused/);
  });

  it("stops a runaway script at timeoutMs, ends the isolate, and starts afresh", async () => {
    const answer = await runtime.run({
      argv: python("while True: pass"),
      limits: { timeoutMs: 3_000, cpuMs: 50 },
      then: python("print('fresh')"),
    });
    expect(answer.error).toBeUndefined();
    expect(answer.result?.timedOut).toBe(true);
    expect(answer.result?.exitCode).toBe(124);
    expect(answer.runningAfter).toBe(false);
    expect(answer.then?.stdout).toBe("fresh\n");
  });
});
