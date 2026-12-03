import { describe, expect, it } from "vitest";
import { type FilesMode, runQuickJs } from "../src/index.js";
import { gated, memFiles, quickjsEngine, readText } from "./helpers.js";

const node = (code: string) => ["node", "-e", code];

// QuickJS reaches files per operation everywhere (its asyncify build suspends on host calls, no
// JSPI needed); copy-in is the alternative.
const modes: FilesMode[] = ["per-operation", "copy"];

describe.each(modes)("runQuickJs, files %s", (mode) => {
  const run = (options: Omit<Parameters<typeof runQuickJs>[0], "engine" | "files">) =>
    runQuickJs({ engine: quickjsEngine(), files: mode, ...options });

  it("runs a script and reports its exit code and output", async () => {
    const files = await memFiles();
    const result = await run({
      args: node("console.log('hello', 6 * 7, {a: [1]}); console.error('oops'); process.exit(3)"),
      mounts: [{ path: "/", files }],
    });
    expect(result.stdout).toBe("hello 42 { a: [ 1 ] }\n");
    expect(result.stderr).toBe("oops\n");
    expect(result.exitCode).toBe(3);
  });

  it("reports an uncaught error on stderr with exit code 1", async () => {
    const files = await memFiles();
    const result = await run({
      args: node("throw new Error('boom')"),
      mounts: [{ path: "/", files }],
    });
    expect(result.stderr).toContain("Error: boom");
    expect(result.exitCode).toBe(1);
  });

  it("reads and writes files through the given FilesApi, sync and async", async () => {
    const files = await memFiles({ "/in.json": '{"n": 21}' });
    const result = await run({
      args: node(`
        const fs = require("fs");
        const n = JSON.parse(fs.readFileSync("/in.json", "utf8")).n;
        fs.mkdirSync("/out/deep", { recursive: true });
        fs.writeFileSync("/out/deep/answer.txt", String(n * 2));
        (async () => {
          await fs.promises.appendFile("/out/deep/answer.txt", "!");
          const text = await require("fs/promises").readFile("/out/deep/answer.txt", "utf8");
          console.log(fs.readdirSync("/").sort(), text, fs.statSync("/out").isDirectory());
        })();
      `),
      mounts: [{ path: "/", files }],
    });
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("[ 'in.json', 'out' ] 42! true\n");
    expect(await readText(files, "/out/deep/answer.txt")).toBe("42!");
  });

  it("removes and renames files", async () => {
    const files = await memFiles({ "/a.txt": "a", "/b.txt": "b" });
    const result = await run({
      args: node(
        `const fs = require("fs"); fs.unlinkSync("/a.txt"); fs.renameSync("/b.txt", "/c.txt");`,
      ),
      mounts: [{ path: "/", files }],
    });
    expect(result.stderr).toBe("");
    expect(await files.exists("/a.txt")).toBe(false);
    expect(await readText(files, "/c.txt")).toBe("b");
  });

  it("gives Node's error codes for missing and existing paths", async () => {
    const files = await memFiles({ "/a.txt": "a" });
    const result = await run({
      args: node(`
        const fs = require("fs");
        for (const f of [() => fs.readFileSync("/nope.txt"), () => fs.mkdirSync("/a.txt"), () => fs.readdirSync("/a.txt")]) {
          try { f(); } catch (e) { console.log(e.code, e.syscall, e.path); }
        }
      `),
      mounts: [{ path: "/", files }],
    });
    expect(result.stdout).toBe(
      "ENOENT open /nope.txt\nEEXIST mkdir /a.txt\nENOTDIR scandir /a.txt\n",
    );
  });

  it("runs a script file and requires modules relative to it, with cwd and argv", async () => {
    const files = await memFiles({
      "/project/main.js":
        "const { twice } = require('./lib/twice'); const data = require('./data.json');\n" +
        "console.log(process.cwd(), twice(data.n), process.argv.slice(2).join(','), require('fs').readFileSync('note.txt', 'utf8'));",
      "/project/lib/twice.js": "exports.twice = (n) => n * 2;",
      "/project/data.json": '{"n": 21}',
      "/project/note.txt": "relative",
    });
    const result = await run({
      args: ["node", "main.js", "x", "y"],
      cwd: "/project",
      mounts: [{ path: "/", files }],
    });
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("/project 42 x,y relative\n");
  });

  it("turns a refusal from the FilesApi into EACCES", async () => {
    const files = gated(
      await memFiles({ "/ok.txt": "fine", "/secret.txt": "no" }),
      (path) => path === "/secret.txt",
    );
    const result = await run({
      args: node(`
        const fs = require("fs");
        console.log(fs.readFileSync("/ok.txt", "utf8"));
        try { fs.readFileSync("/secret.txt", "utf8"); } catch (e) { console.log("denied", e.code, e.message); }
      `),
      mounts: [{ path: "/", files }],
    });
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      "fine\ndenied EACCES EACCES: permission denied, open '/secret.txt'\n",
    );
  });

  it("reports a refused write as the script sees it, or after the run", async () => {
    const store = await memFiles();
    const files = gated(store, (path) => path === "/locked.txt");
    const result = await run({
      args: node(`
        const fs = require("fs");
        try { fs.writeFileSync("/locked.txt", "x"); console.log("written"); } catch (e) { console.log(e.code); }
        fs.writeFileSync("/free.txt", "y");
      `),
      mounts: [{ path: "/", files }],
    });
    expect(await readText(store, "/free.txt")).toBe("y");
    expect(await store.exists("/locked.txt")).toBe(false);
    if (mode === "per-operation") {
      expect(result.stdout).toBe("EACCES\n");
    } else {
      expect(result.stdout).toBe("written\n");
      expect(result.writeBackErrors).toEqual([{ path: "/locked.txt", code: "EACCES" }]);
    }
  });

  it("serves read-only layers and refuses writes to them with EROFS", async () => {
    const files = await memFiles();
    const layer = await memFiles({ "/greet.js": "module.exports = () => 'hi from a layer';" });
    const result = await run({
      args: node(`
        console.log(require("/layers/lib/greet.js")());
        try { require("fs").writeFileSync("/layers/lib/greet.js", "x"); } catch (e) { console.log("refused", e.code); }
      `),
      mounts: [
        { path: "/", files },
        { path: "/layers/lib", files: layer, readOnly: true },
      ],
    });
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("hi from a layer\nrefused EROFS\n");
  });

  it("passes environment variables and stdin", async () => {
    const files = await memFiles();
    const result = await run({
      args: node(`console.log(process.env.GREETING, require("fs").readFileSync(0, "utf8"))`),
      mounts: [{ path: "/", files }],
      env: { GREETING: "hello" },
      stdin: new TextEncoder().encode("from stdin"),
    });
    expect(result.stdout).toBe("hello from stdin\n");
  });

  it("runs timers and awaits them before the run ends", async () => {
    const files = await memFiles();
    const result = await run({
      args: node(`
        setTimeout(() => console.log("second"), 20);
        setTimeout(() => console.log("first"), 1);
        const id = setTimeout(() => console.log("never"), 5); clearTimeout(id);
      `),
      mounts: [{ path: "/", files }],
    });
    expect(result.stdout).toBe("first\nsecond\n");
  });

  it("stops a runaway script at timeoutMs", async () => {
    const files = await memFiles();
    const result = await run({
      args: node("while (true) {}"),
      mounts: [{ path: "/", files }],
      timeoutMs: 200,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
  });

  it("does not let a script catch process.exit", async () => {
    const files = await memFiles();
    const result = await run({
      args: node("try { process.exit(5) } catch {} console.log('still running')"),
      mounts: [{ path: "/", files }],
    });
    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(5);
  });
});

describe.each(modes)("runQuickJs confines the guest, files %s", (mode) => {
  const run = (code: string) =>
    memFiles({ "/a.txt": "A" }).then((files) =>
      runQuickJs({
        engine: quickjsEngine(),
        files: mode,
        args: node(code),
        mounts: [{ path: "/", files }],
        timeoutMs: 5_000,
      }),
    );

  it("turns runaway recursion into the guest's stack overflow", async () => {
    const result = await run("function f() { return f() + 1 } f()");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("stack overflow");
  });

  it("survives file operations deep in a recursion", async () => {
    const deep = await run(
      "var fs = require('fs'); function f(n) { if (n === 0) return fs.readFileSync('/a.txt', 'utf8'); return f(n - 1) } console.log(f(500))",
    );
    expect(deep.stdout).toBe("A\n");
    const overflow = await run(
      "var fs = require('fs'); function f(n) { if (n % 10 === 0) fs.statSync('/a.txt'); return f(n + 1) + 1 } f(1)",
    );
    expect(overflow.exitCode).toBe(1);
    expect(overflow.stderr).toContain("stack overflow");
  });

  it("ends the run, not the host, when the guest exhausts the host's stack", async () => {
    for (const code of [
      "function* g(n) { yield* g(n + 1) } g(0).next()",
      "var o = {}, c = o; for (var i = 0; i < 100000; i++) { c.a = {}; c = c.a } try { JSON.stringify(o) } catch (e) {}",
    ]) {
      const result = await run(code);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Maximum call stack size exceeded");
    }
  });

  it("writes back what the guest wrote before its run ended that way", async () => {
    const files = await memFiles();
    const result = await runQuickJs({
      engine: quickjsEngine(),
      files: mode,
      args: node(
        "require('fs').writeFileSync('/kept.txt', 'k'); function* g(n) { yield* g(n + 1) } g(0).next()",
      ),
      mounts: [{ path: "/", files }],
    });
    expect(result.exitCode).toBe(1);
    expect(await readText(files, "/kept.txt")).toBe("k");
  });

  it("reports a thrown promise or a hostile error object as an uncaught error", async () => {
    const promise = await run("throw Promise.resolve(1)");
    expect(promise.exitCode).toBe(1);
    const hostile = await run(
      "throw { get message() { require('fs').statSync('/a.txt'); return 'm' }, toJSON() { require('fs').statSync('/a.txt') } }",
    );
    expect(hostile.exitCode).toBe(1);
  });

  it("keeps the run's result when guest code reached from the host touches files", async () => {
    const result = await run(
      "require('fs').writeFileSync('/out.txt', 'x');" +
        "globalThis.__lightContainer.nextTimer = function () { require('fs').statSync('/a.txt'); return -1 };" +
        "setTimeout(function () {}, 5)",
    );
    expect(result.timedOut).toBe(false);
  });
});

describe("runQuickJs, per operation", () => {
  it("makes each file operation one call on the capability, when it happens", async () => {
    const files = gated(await memFiles({ "/a.txt": "a" }), () => false);
    await runQuickJs({
      engine: quickjsEngine(),
      args: node(
        `require("fs").readFileSync("/a.txt"); require("fs").writeFileSync("/b.txt", "b");`,
      ),
      mounts: [{ path: "/", files }],
    });
    expect(files.calls).toEqual(["stats /a.txt", "read /a.txt", "write /b.txt"]);
  });
});
