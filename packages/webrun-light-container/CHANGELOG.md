# @statewalker/webrun-light-container

## 0.2.0

### Minor Changes

- 8ea0bb6: `engine.python = PYTHON_WORKERS`: `python` runs on the runtime's own Python (workerd's Python
  Workers) in the Worker Loader isolate, its files reached per operation through the given
  capabilities (statewalker/statewalker-root#418).

## 0.1.0

### Minor Changes

- 7bb7ac0: First release: `createLightContainer` runs one python (CPython for WASI) or node-style (QuickJS) command in a Worker Loader isolate, with only the capabilities its caller passes. Files are reached per operation and revoked when a run ends; there is no network unless a `fetch` capability is given; the isolate's env is empty. `runWasi`, `runPython` and `runQuickJs` run the engines directly.
