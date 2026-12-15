/**
 * webrun-datalog: a Datalog engine in pure TypeScript, extracted from webrun-biscuit
 * (statewalker-root#647).
 *
 *   const db = new Database()
 *     .add("parent", "ann", "bob")
 *     .add("parent", "bob", "cid")
 *     .define("ancestor($a, $b) <- parent($a, $b); ancestor($a, $c) <- parent($a, $b), ancestor($b, $c);");
 *   db.query("r($x) <- ancestor({who}, $x)", { params: { who: "ann" } }); // [["bob"], ["cid"]]
 *
 * The engine itself (terms, the origin-tracked fixpoint, the expression VM) and the text parser
 * are exported too: webrun-biscuit's tokens run on them.
 */
export * from "./database.js";
export * from "./datalog.js";
export * from "./parser.js";
