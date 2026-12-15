# webrun-capabilities — agent instructions

Capabilities and confinement on web APIs: `@statewalker/webrun-datalog` (the Datalog engine),
`@statewalker/webrun-biscuit` (Biscuit tokens on it), and later `@statewalker/webrun-light-container`. A layer-0 project of the statewalker
ecosystem, in the `p2p` subject.

**Every session starts in [statewalker/statewalker-root](https://github.com/statewalker/statewalker-root)**:
its `CLAUDE.md` and `docs/` hold the process (tickets, claims, the merge gate, releases) and win
over this file where they disagree. Plans and specs are issues there; an issue about this project
alone goes to this repository's tracker.

## Stack

pnpm 10 workspaces (corepack), TypeScript, Vitest, Biome 2 (lint and format), Rolldown (bundles),
turbo, changesets. External dependencies use the pnpm catalog (`catalog:`) in
`pnpm-workspace.yaml`; internal ones `workspace:^`. CI is the shared workflow of
`statewalker/statewalker-ci` (`.github/workflows/ci.yml`, baseline `library`).

## Rules

- **Portable code only** in `packages/*/src`: web APIs (Web Crypto, Web Streams, `fetch`), no
  `node:*` imports and no WASM. Tests may use Node.
- **Tests first**: a bug fix carries a regression test, new behaviour carries tests.
- **Releases only through CI**: add a changeset; never `npm publish` or `pnpm publish` by hand.
- Before reporting done: `pnpm lint:check && pnpm format:check && pnpm build && pnpm typecheck &&
  pnpm typecheck:tests && pnpm test`.
