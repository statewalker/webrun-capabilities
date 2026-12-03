import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Runtime, type RuntimeName, startRuntime } from "./container/harness.js";

const python = (code: string) => ["python", "-c", code];
const node = (code: string) => ["node", "-e", code];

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

  it("runs a node-style script in QuickJS through the same capabilities", async () => {
    const answer = await runtime.run({
      files: { "/in.txt": "21", "/secret.txt": "no" },
      denied: ["/secret.txt"],
      argv: node(
        "const fs = require('fs'); const n = Number(fs.readFileSync('/in.txt', 'utf8'));\n" +
          "fs.mkdirSync('/out', { recursive: true }); fs.writeFileSync('/out/answer.txt', String(n * 2));\n" +
          "try { fs.readFileSync('/secret.txt'); } catch (e) { console.log(e.code); }\n" +
          "console.log(process.argv.length, typeof fetch);",
      ),
    });
    expect(answer.error).toBeUndefined();
    expect(answer.result?.stderr).toBe("");
    expect(answer.result?.stdout).toBe("EACCES\n1 undefined\n");
    expect(answer.result?.exitCode).toBe(0);
    expect(answer.files["/out/answer.txt"]).toBe("42");
    expect(answer.calls).toContain("write /out/answer.txt");
  });

  it("stops a runaway QuickJS script at timeoutMs, on every runtime", async () => {
    const answer = await runtime.run({
      argv: node("for (;;) {}"),
      limits: { timeoutMs: 1_000 },
      afterwards: node("console.log('fresh')"),
    });
    expect(answer.error).toBeUndefined();
    expect(answer.result?.timedOut).toBe(true);
    expect(answer.result?.exitCode).toBe(124);
    expect(answer.afterwards?.stdout).toBe("fresh\n");
  });

  // #4: QuickJS checks its own deadline only between bytecode steps, so long work inside one C
  // call (a huge JSON.stringify) overruns it. The parent's timer ends the isolate from outside,
  // where the isolate has its own thread (cellb; on Cloudflare cpuMs does). On workerd the parent
  // shares the guest's thread and the run overruns (README).
  it.runIf(name === "cellb")("ends QuickJS stuck inside one long C call at timeoutMs", async () => {
    const started = Date.now();
    const answer = await runtime.run({
      argv: node(
        "var s = '\\\\'.repeat(1 << 26);\n" +
          "for (var i = 0; i < 20; i++) { try { JSON.stringify(s) } catch (e) {} }",
      ),
      limits: { timeoutMs: 1_500 },
      afterwards: node("console.log('fresh')"),
    });
    expect(answer.error).toBeUndefined();
    expect(answer.result?.timedOut).toBe(true);
    expect(answer.result?.exitCode).toBe(124);
    expect(answer.result?.wallMs).toBeLessThan(5_000);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(answer.afterwards?.stdout).toBe("fresh\n");
  });

  it("refuses a command for an engine the container was not given", async () => {
    const answer = await runtime.run({ engines: ["python"], argv: node("1") });
    expect(answer.error).toMatch(/no engine for "node"/);
  });

  it("revokes the files of a run that timed out: a late write never lands", async () => {
    const answer = await runtime.run({
      files: { "/slow.txt": "slow" },
      slow: { path: "/slow.txt", ms: 1_500 },
      argv: python("open('/slow.txt').read()\nopen('/late.txt', 'w').write('late')"),
      limits: { timeoutMs: 300 },
      settleMs: 2_500,
    });
    expect(answer.error).toBeUndefined();
    expect(answer.result?.timedOut).toBe(true);
    expect(answer.files["/late.txt"]).toBeUndefined();
    expect(answer.calls).not.toContain("write /late.txt");
  });

  // See below: on workerd a busy guest blocks the parent, so this runs where the isolate has its
  // own thread.
  it.runIf(name === "cellb")(
    "ends a busy isolate at timeoutMs: it writes nothing afterwards",
    async () => {
      const answer = await runtime.run({
        argv: python("i = 0\nwhile i < 5_000_000: i += 1\nopen('/late.txt', 'w').write('late')"),
        limits: { timeoutMs: 300 },
        settleMs: 4_000,
      });
      expect(answer.error).toBeUndefined();
      expect(answer.result?.timedOut).toBe(true);
      expect(answer.files["/late.txt"]).toBeUndefined();
      expect(answer.calls).not.toContain("write /late.txt");
    },
  );

  // workerd runs a loaded isolate on its parent's thread and does not enforce `cpuMs`
  // (its limit enforcer is a no-op outside Cloudflare), so a guest busy loop there blocks the
  // parent's timer too, and nothing can stop it. On Cloudflare `cpuMs` ends such a script; cellb
  // runs the isolate on its own thread, so `timeoutMs` ends it. This is a property of the
  // runtime, documented in the README, not a gap in the container.
  it.runIf(name === "cellb")(
    "stops a runaway script at timeoutMs, ends the isolate, and starts afresh",
    async () => {
      const answer = await runtime.run({
        argv: python("while True: pass"),
        limits: { timeoutMs: 3_000, cpuMs: 50 },
        afterwards: python("print('fresh')"),
      });
      expect(answer.error).toBeUndefined();
      expect(answer.result?.timedOut).toBe(true);
      expect(answer.result?.exitCode).toBe(124);
      expect(answer.runningAfter).toBe(false);
      expect(answer.afterwards?.stdout).toBe("fresh\n");
    },
  );
});
