// What a guest isolate itself can reach: its env bindings, and the network. Shared by the guests.
import type { IsolateReport } from "../src/container/protocol.js";

export async function inspectIsolate(env: object | undefined): Promise<IsolateReport> {
  let network: string;
  try {
    const response = await fetch("http://light-container.invalid/");
    network = `reached (${response.status})`;
  } catch (error) {
    network = `refused: ${error instanceof Error ? error.message : String(error)}`;
  }
  return {
    env: Object.keys(env ?? {}),
    network,
    jspi: typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function",
  };
}
