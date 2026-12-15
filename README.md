# webrun-capabilities

Capabilities and confinement on web APIs alone, for Node, browsers, Workers and Durable Objects.

| Package | What it holds |
|---|---|
| [`@statewalker/webrun-light-container`](packages/webrun-light-container) | Light containers: one python (CPython for WASI) or node-style (QuickJS) script with only the capabilities passed in. In progress, not published yet. |
| [`@statewalker/webrun-datalog`](packages/webrun-datalog) | A Datalog engine in pure TypeScript: terms, rules with expressions, a fixpoint within run limits, the Biscuit Datalog text syntax, and a fact database for queries. Extracted from webrun-biscuit (statewalker/statewalker-root#647). Not published yet. |
| [`@statewalker/webrun-biscuit`](packages/webrun-biscuit) | [Biscuit](https://biscuitsec.org) authorization tokens in pure TypeScript: codec, signature chain, authorizer and builder, on webrun-datalog's engine and parser. No WASM, no Node built-ins. |

`webrun-biscuit` moved here from [`statewalker/httpeers`](https://github.com/statewalker/httpeers)
with its history (statewalker/statewalker-root#98). Pull request numbers in its older commit
messages refer to httpeers.

## Develop

```bash
corepack enable
pnpm install
pnpm build
pnpm test          # the main suites
pnpm test:nightly  # webrun-biscuit against the reference implementation (WASM), run nightly in CI
pnpm lint:check && pnpm format:check && pnpm typecheck && pnpm typecheck:tests
```

Releases go through CI only: a changeset (`pnpm changeset`) with the change, then the
"chore: version packages" pull request publishes on merge (`.changeset/README.md`).

## License

MIT
