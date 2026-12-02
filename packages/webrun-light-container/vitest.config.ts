// The Node suites. Each run of a guest takes the copy-in/write-back path everywhere, and the
// per-operation (JSPI) path too where the runtime has JSPI: Node 24 exposes it behind
// --experimental-wasm-jspi (Node 22's V8 only knows an older proposal, so there the flag changes
// nothing and the suites take copy-in alone). workerd has JSPI on by default.
export default {
  test: {
    globals: true,
    environment: "node",
    include: ["tests/*.test.ts"],
    testTimeout: 60_000,
    execArgv: ["--experimental-wasm-jspi"],
  },
};
