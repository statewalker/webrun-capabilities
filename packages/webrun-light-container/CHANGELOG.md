# @statewalker/webrun-light-container

## 0.1.0

### Minor Changes

- 7bb7ac0: First release: `createLightContainer` runs one python (CPython for WASI) or node-style (QuickJS) command in a Worker Loader isolate, with only the capabilities its caller passes. Files are reached per operation and revoked when a run ends; there is no network unless a `fetch` capability is given; the isolate's env is empty. `runWasi`, `runPython` and `runQuickJs` run the engines directly.
