---
"@statewalker/webrun-light-container": minor
---

First release: `createLightContainer` runs one python (CPython for WASI) or node-style (QuickJS) command in a Worker Loader isolate, with only the capabilities its caller passes. Files are reached per operation and revoked when a run ends; there is no network unless a `fetch` capability is given; the isolate's env is empty. `runWasi`, `runPython` and `runQuickJs` run the engines directly.
