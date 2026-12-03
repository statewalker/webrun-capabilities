// What the parent and the guest worker exchange over RPC (plain values only).

export interface ExecRequest {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdin?: Uint8Array;
  maxFileBytes?: number;
  /** The container's `timeoutMs`, for engines that can stop themselves (QuickJS). */
  timeoutMs?: number;
}

/** What the isolate can reach, from inside it (`LightContainer.inspect`). */
export interface IsolateReport {
  /** The names of its env bindings: empty unless the caller passed some. */
  env: string[];
  /** What a global `fetch` did: `refused: …` when the container has no `fetch` capability. */
  network: string;
  /** Whether the isolate has JSPI (files per operation) or copies files in. */
  jspi: boolean;
}
