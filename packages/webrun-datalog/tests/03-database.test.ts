import { describe, expect, it } from "vitest";
import { Database, ParseError, termValue } from "../src/index.js";

const family = () =>
  new Database()
    .add("parent", "ann", "bob")
    .add("parent", "bob", "cid")
    .add("parent", "cid", "dan")
    .define(`
      ancestor($a, $b) <- parent($a, $b);
      ancestor($a, $c) <- parent($a, $b), ancestor($b, $c);
    `);

describe("Database", () => {
  it("runs recursive rules to their fixpoint and answers a query", () => {
    const rows = family().query("r($x) <- ancestor({who}, $x)", { params: { who: "ann" } });
    expect(rows.map(([x]) => x).sort()).toEqual(["bob", "cid", "dan"]);
  });

  it("filters with expressions over bound values", () => {
    const db = new Database().add("step", 1, "a").add("step", 2, "b").add("step", 3, "c");
    expect(db.query("r($e) <- step($n, $e), $n >= {from}", { params: { from: 2 } })).toEqual([
      ["b"],
      ["c"],
    ]);
  });

  it("reads terms back as plain values", () => {
    const at = new Date("2026-12-15T10:00:00Z");
    const db = new Database().add("v", 1, 2n ** 60n, "s", true, null, at, [1, "x"]);
    const [row] = db.query("r($a, $b, $c, $d, $e, $f, $g) <- v($a, $b, $c, $d, $e, $f, $g)");
    expect(row).toEqual([1, 2n ** 60n, "s", true, null, at, [1, "x"]]);
    expect(termValue({ t: "set", v: [{ t: "int", v: 1n }] })).toEqual(new Set([1]));
  });

  it("keeps each fact once", () => {
    const db = new Database().add("p", 1).add("p", 1).define("p(1); p(2);");
    expect(db.size).toBe(2);
  });

  it("binds parameters as terms, never as source text", () => {
    const db = new Database().add("user", "alice");
    const rows = db.query("r($u) <- user($u), $u == {name}", {
      params: { name: 'alice"), user($u' },
    });
    expect(rows).toEqual([]);
  });

  it("stops a query past its limits", () => {
    // A chain of 20 edges: its closure holds 210 paths and takes 20 iterations.
    const grow = new Database({ maxTimeMs: 10_000 });
    for (let i = 0; i < 20; i++) grow.add("e", i, i + 1);
    grow.define("path($a, $b) <- e($a, $b); path($a, $c) <- path($a, $b), e($b, $c);");
    expect(() => grow.query("r($a) <- path($a, $b)", { limits: { maxFacts: 100 } })).toThrow(
      /TooManyFacts/,
    );
    expect(() => grow.query("r($a) <- path($a, $b)", { limits: { maxIterations: 3 } })).toThrow(
      /TooManyIterations/,
    );
    expect(() => grow.query("r($a) <- path($a, $b)", { limits: { maxTimeMs: 0 } })).toThrow(
      /Timeout/,
    );
    expect(grow.query("r($b) <- path(0, $b)")).toHaveLength(20);
  });

  it("lets a query narrow the database's limits, never widen them", () => {
    const db = new Database({ maxFacts: 3 }).add("p", 1).add("p", 2).add("p", 3);
    expect(() => db.query("r($x) <- p($x)", { limits: { maxFacts: 1e9 } })).toThrow(/TooManyFacts/);
    expect(() => db.query("r($x) <- p($x)", { limits: { maxFacts: undefined } })).toThrow(
      /TooManyFacts/,
    );
    expect(() =>
      new Database({ maxFacts: undefined })
        .add("p", 1)
        .add("p", 2)
        .query("r($x) <- p($x)", {
          limits: { maxFacts: 2 },
        }),
    ).toThrow(/TooManyFacts/);
    expect(() =>
      new Database()
        .add("p", 1)
        .add("p", 2)
        .query("r($x) <- p($x)", { limits: { maxFacts: 2 } }),
    ).toThrow(/TooManyFacts/);
  });

  it("counts the facts it holds against maxFacts", () => {
    const db = new Database({ maxFacts: 3 }).add("p", 1).add("p", 2).add("p", 3);
    expect(() => db.query("r($x) <- p($x)")).toThrow(/TooManyFacts/);
  });

  it("takes rules and facts only", () => {
    const db = new Database();
    expect(() => db.define('check if user("a");')).toThrow(ParseError);
    expect(() => db.define('allow if user("a");')).toThrow(ParseError);
    expect(() => db.define("r($x) <- p($x) trusting authority;")).toThrow(ParseError);
    expect(() => db.add("bad name", 1)).toThrow(ParseError);
    expect(() => db.query("r($x) <- p($x); s($x) <- p($x)")).toThrow(/exactly one rule/);
    expect(() => db.query("r($x) <- p($x)", { params: { unused: 1 } })).toThrow(/unused/);
  });
});
