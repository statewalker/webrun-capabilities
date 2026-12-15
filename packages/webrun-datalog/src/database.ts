/**
 * A fact database over the engine, for callers that are not Biscuit tokens: facts added from
 * plain values, rules written in the Datalog text syntax, and queries that run the rules to their
 * fixpoint within run limits. Every fact and rule has one origin, so the origin tracking the
 * engine does for tokens changes nothing here.
 */
import {
  AUTHORIZER,
  ExecutionError,
  type Fact,
  factKey,
  type MapKey,
  Origin,
  type Rule,
  type RunLimits,
  type Term,
  TrustedOrigins,
  World,
} from "./datalog.js";
import { type Params, type ParamValue, ParseError, Parser, paramTerm } from "./parser.js";

/** A value read back from a term. */
export type Value =
  | string
  | number
  | bigint
  | boolean
  | null
  | Date
  | Uint8Array
  | Value[]
  | Set<Value>
  | Map<string | number | bigint, Value>;

/** One result of a query: the values of its head's terms, in order. */
export type Row = Value[];

/**
 * The default budget of a query: the facts it may hold (those added included), the fixpoint's
 * iterations, and its time. Wider than a token's (`DEFAULT_LIMITS`): a database holds data, not
 * a few dozen grants.
 */
export const DATABASE_LIMITS: RunLimits = {
  maxFacts: 100_000,
  maxIterations: 100,
  maxTimeMs: 1000,
};

export interface QueryOptions {
  /** Values bound to the query's `{name}` parameters: terms, never source text. */
  params?: Params;
  /** Narrows `DATABASE_LIMITS`, or the limits the database was made with. */
  limits?: Partial<RunLimits>;
}

/** A predicate name the parser reads back: one or more of `[A-Za-z0-9_:]` (tests/grammar-cases.ts). */
const NAME = /^[A-Za-z0-9_:]+$/;

const ORIGIN = 0;
const TRUSTED = new TrustedOrigins([ORIGIN, AUTHORIZER]);

/** A term as a plain value: integers that fit become numbers, dates `Date`s. */
export function termValue(term: Term): Value {
  switch (term.t) {
    case "int":
      return Number.isSafeInteger(Number(term.v)) ? Number(term.v) : term.v;
    case "str":
    case "bool":
    case "bytes":
      return term.v;
    case "null":
      return null;
    case "date":
      return new Date(Number(term.v) * 1000);
    case "set":
      return new Set(term.v.map(termValue));
    case "array":
      return term.v.map(termValue);
    case "map":
      return new Map(term.v.map(([k, v]) => [mapKeyValue(k), termValue(v)]));
    case "var":
      throw new ExecutionError("InvalidType", "a result holds a variable");
  }
}

const mapKeyValue = (key: MapKey): string | number | bigint =>
  key.t === "str" ? key.v : Number.isSafeInteger(Number(key.v)) ? Number(key.v) : key.v;

/** Statements of `src`: rules and facts only (no checks, policies or trust scopes). */
function rulesAndFacts(src: string, params: Params | undefined): { rules: Rule[]; facts: Fact[] } {
  const parser = new Parser(src, undefined, params);
  const rules: Rule[] = [];
  const facts: Fact[] = [];
  for (const statement of parser.parse()) {
    if (statement.k === "fact") facts.push(statement.fact);
    else if (statement.k === "rule") {
      if (statement.rule.scopes.length > 0)
        throw new ParseError("a database rule has no trust scope");
      rules.push(statement.rule);
    } else throw new ParseError(`a database takes rules and facts, not a ${statement.k}`);
  }
  const unused = parser.unusedParameters();
  if (unused.length) throw new ParseError(`unused parameters: ${unused.join(", ")}`);
  return { rules, facts };
}

/** `limits`, lowered field by field by `narrow` (a wider or absent value changes nothing). */
function narrower(limits: RunLimits, narrow: Partial<RunLimits> = {}): RunLimits {
  return {
    maxFacts: Math.min(limits.maxFacts, narrow.maxFacts ?? Number.POSITIVE_INFINITY),
    maxIterations: Math.min(limits.maxIterations, narrow.maxIterations ?? Number.POSITIVE_INFINITY),
    maxTimeMs: Math.min(limits.maxTimeMs, narrow.maxTimeMs ?? Number.POSITIVE_INFINITY),
  };
}

export class Database {
  private readonly facts = new Map<string, Fact>();
  private readonly rules: Rule[] = [];
  private readonly limits: RunLimits;

  constructor(limits: Partial<RunLimits> = {}) {
    // An absent or undefined field keeps the default.
    this.limits = {
      maxFacts: limits.maxFacts ?? DATABASE_LIMITS.maxFacts,
      maxIterations: limits.maxIterations ?? DATABASE_LIMITS.maxIterations,
      maxTimeMs: limits.maxTimeMs ?? DATABASE_LIMITS.maxTimeMs,
    };
  }

  /** The number of distinct facts added. */
  get size(): number {
    return this.facts.size;
  }

  /** Adds the fact `name(values…)`; a fact already there is not added twice. */
  add(name: string, ...values: ParamValue[]): this {
    if (!NAME.test(name)) throw new ParseError(`not a predicate name: "${name}"`);
    const fact: Fact = {
      predicate: { name, terms: values.map((value, i) => paramTerm(`${name}#${i}`, value)) },
    };
    this.facts.set(factKey(fact), fact);
    return this;
  }

  /** Adds the rules and facts of `src`, in the Datalog text syntax (`head($x) <- body($x);`). */
  define(src: string, params?: Params): this {
    const { rules, facts } = rulesAndFacts(src, params);
    for (const fact of facts) this.facts.set(factKey(fact), fact);
    this.rules.push(...rules);
    return this;
  }

  /**
   * The distinct rows `query`, one rule (`result($x) <- ...`, no trailing `;` needed), derives
   * once the database's rules reach their fixpoint. Throws an `ExecutionError` past the limits:
   * `TooManyFacts`, `TooManyIterations` or `Timeout`.
   */
  query(query: string, options: QueryOptions = {}): Row[] {
    const src = query.trimEnd().endsWith(";") ? query : `${query};`;
    const { rules, facts } = rulesAndFacts(src, options.params);
    if (rules.length !== 1 || facts.length !== 0)
      throw new ParseError("a query is exactly one rule");
    const limits = narrower(this.limits, options.limits);
    if (this.facts.size >= limits.maxFacts) throw new ExecutionError("TooManyFacts");
    const world = new World();
    const origin = Origin.of(ORIGIN);
    for (const fact of this.facts.values()) world.addFact(origin, fact);
    for (const rule of this.rules) world.addRule(ORIGIN, TRUSTED, rule);
    try {
      world.run(limits);
      return world.query(rules[0], TRUSTED).map((p) => p.terms.map(termValue));
    } finally {
      world.endBudget();
    }
  }
}
