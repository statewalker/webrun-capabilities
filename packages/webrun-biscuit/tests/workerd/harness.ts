// Runs tests/workerd/worker.ts (bundled with the package's source) under workerd from npm, the
// runtime of Cloudflare Workers and CellD, and posts requests to it.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";

const COMPATIBILITY_DATE = "2026-11-01";
const REQUEST_TIMEOUT_MS = 60_000;

export interface Workerd {
  post(body: unknown): Promise<unknown>;
  close(): void;
}

export async function startWorkerd(): Promise<Workerd> {
  const dir = mkdtempSync(join(tmpdir(), "webrun-biscuit-workerd-"));
  const bundle = await rolldown({
    input: fileURLToPath(new URL("./worker.ts", import.meta.url)),
    platform: "neutral",
    treeshake: true,
  });
  await bundle.write({ file: join(dir, "index.js"), format: "esm" });
  await bundle.close();
  writeFileSync(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = (
    modules = [ (name = "index.js", esModule = embed "index.js") ],
    compatibilityDate = "${COMPATIBILITY_DATE}" )) ],
  sockets = [ (name = "http", address = "127.0.0.1:0", http = (), service = "main") ],
);
`,
  );
  const { default: binary } = await import("workerd");
  const child = spawn(binary, ["serve", join(dir, "config.capnp"), "--control-fd=3"], {
    stdio: ["ignore", "inherit", "inherit", "pipe"],
  });
  const kill = () => {
    if (child.exitCode === null) child.kill("SIGKILL");
  };
  process.on("exit", kill);
  const port = await new Promise<number>((resolve, reject) => {
    let buffered = "";
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`workerd exited with ${code}`)));
    child.stdio[3]?.on("data", (data: Buffer) => {
      buffered += data.toString();
      for (const line of buffered.split("\n")) {
        try {
          const event = JSON.parse(line) as { event?: string; port?: number };
          if (event.event === "listen" && event.port) resolve(event.port);
        } catch {
          // An incomplete line.
        }
      }
    });
  });
  return {
    async post(body) {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`workerd answered ${response.status}: ${text.slice(0, 500)}`);
      }
    },
    close() {
      process.off("exit", kill);
      kill();
    },
  };
}
