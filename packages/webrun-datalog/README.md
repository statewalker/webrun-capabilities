# @statewalker/webrun-datalog

A Datalog engine in pure TypeScript, with no WASM and no Node built-ins: it runs in Node, browsers,
Workers and Durable Objects. It was extracted from
[`@statewalker/webrun-biscuit`](../webrun-biscuit) (statewalker/statewalker-root#647), whose tokens
run on it, so that other programs can query their own facts.

## Use

```ts
import { Database } from "@statewalker/webrun-datalog";

const db = new Database()
  .add("parent", "ann", "bob")
  .add("parent", "bob", "cid")
  .define(`
    ancestor($a, $b) <- parent($a, $b);
    ancestor($a, $c) <- parent($a, $b), ancestor($b, $c);
  `);

db.query("r($x) <- ancestor({who}, $x)", { params: { who: "ann" } });
// [["bob"], ["cid"]]
```

- **`add(name, ...values)`** adds one fact. Values are strings, numbers (safe integers), bigints
  (64-bit), booleans, `null`, `Date`s (whole seconds), `Uint8Array`s, arrays and `Set`s.
- **`define(src, params?)`** adds rules and facts in the Biscuit Datalog text syntax. Checks,
  policies and trust scopes are refused: they belong to tokens.
- **`query(rule, { params, limits })`** runs the rules to their fixpoint and returns the distinct
  rows the one rule derives, as plain values (integers that fit become numbers).
- **Parameters** (`{name}`) are bound as terms, never spliced into the source, so no value can
  change the shape of a query.

## Limits

Every query runs within `RunLimits`: `maxFacts` (the facts the query holds, the added ones
included), `maxIterations` of the fixpoint, and `maxTimeMs`, checked inside the joins. The
defaults are `DATABASE_LIMITS` (100,000 facts, 100 iterations, 1 s); pass narrower ones to the
constructor or to one query. Past a limit, the query throws an `ExecutionError` whose `kind` is
`TooManyFacts`, `TooManyIterations` or `Timeout`.

## The language

The [Biscuit Datalog](https://doc.biscuitsec.org/reference/datalog) syntax: variables are `$x`,
rules are `head($x) <- body($x), $x > 1`, and expressions cover integers, strings, dates, bytes,
booleans, sets, arrays and maps. There is no negation and no aggregation: a query that needs
"the last" or "not yet ended" adds facts that carry the bound (for example an interval's end).

## Modules

| path | what it does |
| --- | --- |
| `src/datalog.ts` | term model, canonical keys, origin-tracked fixpoint engine, expression VM |
| `src/parser.ts` | Datalog text syntax to the runtime model, with `{name}` parameters |
| `src/database.ts` | the fact database: facts from values, rules from text, queries within limits |

| test | covers |
| --- | --- |
| `01-datalog` | engine unit tests ported from the Rust `datalog` module |
| `02-parser` | terms, precedence, closures, scopes, predicate/expression disambiguation, the reference's name and arity rules |
| `03-database` | the database: recursion, expressions, values, parameters, limits, refused statements |

## License

MIT
