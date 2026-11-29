/**
 * Converts a legacy Fireberry query string into a Query v3 filter.
 *
 * v3 accepts only an AND of groups, each group all-AND or all-OR, and groups cannot nest.
 * The string is parsed into a tree and rewritten into that form. Where the legacy endpoint
 * read a string differently from the obvious, the converted filter keeps the legacy meaning
 * (each verified against the live API).
 */
import { FireberryError, FireberryErrorCode } from '../errors';
import type { QueryV3Condition, QueryV3FilterGroup, QueryV3Operator } from '../types/query';

/** Most groups one OR may expand into before the query is rejected */
const MAX_EXPANDED_GROUPS = 20;

const OPERATORS: ReadonlyArray<readonly [legacy: string, v3: QueryV3Operator]> = [
  ['is-not-null', 'is-not-null'],
  ['is-null', 'is-null'],
  ['not-start-with', 'not-start-with'],
  ['start-with', 'start-with'],
  ['!=', 'ne'],
  ['<=', 'le'],
  ['>=', 'ge'],
  ['=', 'eq'],
  ['<', 'lt'],
  ['>', 'gt'],
];

type Node =
  | { kind: 'condition'; condition: QueryV3Condition }
  | { kind: 'and' | 'or'; children: Node[] };

function fail(reason: string, query: string): never {
  throw new FireberryError(`Cannot convert query to Query v3: ${reason}`, {
    code: FireberryErrorCode.INVALID_REQUEST,
    context: { query },
  });
}

/** `2026-03-22`, optionally with a time and zone; the first group is the day */
const DATE_VALUE = /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

const leaf = (fieldName: string, operator: QueryV3Operator, value?: string): Node => ({
  kind: 'condition',
  condition: value === undefined ? { fieldName, operator } : { fieldName, operator, value },
});

/**
 * On the legacy endpoint `>`, `=` and `!=` compare a date by day only; `<`, `<=` and `>=`
 * use the time, as v3 does. The first three are rewritten with `ge`/`lt` ranges, because
 * v3 date `ne` never matches and an OR of date `eq` matches too much.
 */
function toNode(fieldName: string, operator: QueryV3Operator, value: string): Node {
  const day = DATE_VALUE.exec(value)?.[1];
  if (day) {
    if (operator === 'gt') {
      return leaf(fieldName, 'ge', nextDay(day));
    }
    if (operator === 'eq') {
      return { kind: 'and', children: [leaf(fieldName, 'ge', day), leaf(fieldName, 'lt', nextDay(day))] };
    }
    if (operator === 'ne') {
      // Legacy `!=` also returns records with no date
      return {
        kind: 'or',
        children: [leaf(fieldName, 'lt', day), leaf(fieldName, 'ge', nextDay(day)), leaf(fieldName, 'is-null')],
      };
    }
  }
  return leaf(fieldName, operator, value);
}

/** Reverses escapeQueryValue */
function unescapeValue(value: string): string {
  return value.replace(/\\(\\|\(|\)|or(?![A-Za-z0-9_])|and(?![A-Za-z0-9_]))/gi, '$1');
}

class Parser {
  private position = 0;

  constructor(private readonly source: string) {}

  parse(): Node {
    const node = this.expression();
    if (this.position < this.source.length) {
      fail(`unexpected "${this.source.slice(this.position, this.position + 20)}"`, this.source);
    }
    return node;
  }

  /**
   * As on the legacy endpoint, the first operator of a chain applies to the whole chain:
   * `a or b and c` is `a or b or c`. Each parenthesis level decides for itself.
   */
  private expression(): Node {
    const children = [this.term()];
    let kind: 'and' | 'or' | undefined;

    for (;;) {
      this.skipSpaces();
      if (this.position >= this.source.length || this.source[this.position] === ')') {
        return kind ? { kind, children } : children[0];
      }
      const join = /^(and|or)(?![A-Za-z0-9_])/i.exec(this.source.slice(this.position));
      if (!join) {
        fail('expected "and" or "or" between conditions', this.source);
      }
      this.position += join[0].length;
      kind ??= join[1].toLowerCase() as 'and' | 'or';
      children.push(this.term());
    }
  }

  private term(): Node {
    this.skipSpaces();
    this.expect('(');
    this.skipSpaces();
    if (this.source[this.position] === '(') {
      const inner = this.expression();
      this.expect(')');
      return inner;
    }
    return this.condition();
  }

  private condition(): Node {
    const field = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.source.slice(this.position))?.[0];
    if (!field) {
      fail('expected a field name', this.source);
    }
    this.position += field.length;
    this.skipSpaces();

    const rest = this.source.slice(this.position);
    const match = OPERATORS.find(([legacy]) => {
      if (!rest.toLowerCase().startsWith(legacy)) {
        return false;
      }
      // Word operators must end at a space or the closing parenthesis
      return !/[a-z]$/.test(legacy) || /^[\s)]|^$/.test(rest.slice(legacy.length));
    });
    if (!match) {
      fail(`unsupported operator "${rest.split(/[\s)]/)[0]}" on field "${field}"`, this.source);
    }
    const [legacy, operator] = match;
    this.position += legacy.length;

    let value = this.rawValue().trim();
    this.expect(')');

    if (operator === 'is-null' || operator === 'is-not-null') {
      if (value) {
        fail(`"${legacy}" takes no value`, this.source);
      }
      return { kind: 'condition', condition: { fieldName: field, operator } };
    }

    value = unescapeValue(value);
    if (value.length > 1 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    if (!value) {
      fail(`missing value for field "${field}"`, this.source);
    }
    return toNode(field, operator, value);
  }

  /** Reads up to the parenthesis that closes the condition */
  private rawValue(): string {
    const start = this.position;
    let depth = 0;
    while (this.position < this.source.length) {
      const char = this.source[this.position];
      if (char === '\\') {
        this.position += 2;
        continue;
      }
      if (char === '(') {
        depth++;
      } else if (char === ')') {
        if (depth === 0) {
          break;
        }
        depth--;
      }
      this.position++;
    }
    return this.source.slice(start, this.position);
  }

  private expect(char: string): void {
    if (this.source[this.position] !== char) {
      fail(`expected "${char}" at position ${this.position}`, this.source);
    }
    this.position++;
  }

  private skipSpaces(): void {
    while (/\s/.test(this.source[this.position] ?? '')) {
      this.position++;
    }
  }
}

/** Rewrites the tree as an AND of OR clauses */
function toClauses(node: Node, query: string): QueryV3Condition[][] {
  if (node.kind === 'condition') {
    return [[node.condition]];
  }
  const parts = node.children.map((child) => toClauses(child, query));
  if (node.kind === 'and') {
    return parts.flat();
  }
  return parts.reduce((left, right) => {
    if (left.length * right.length > MAX_EXPANDED_GROUPS) {
      fail(`it expands into too many filter groups (more than ${MAX_EXPANDED_GROUPS})`, query);
    }
    return left.flatMap((a) => right.map((b) => [...a, ...b]));
  });
}

/** `f = a or f = b` is a single `eq-in` condition */
function asEqIn(clause: QueryV3Condition[]): QueryV3Condition | undefined {
  const [first] = clause;
  if (clause.length < 2 || !clause.every((c) => c.operator === 'eq' && c.fieldName === first.fieldName)) {
    return undefined;
  }
  return {
    fieldName: first.fieldName,
    operator: 'eq-in',
    value: clause.map((c) => c.value as string),
  };
}

export function legacyQueryToFilter(query: string): QueryV3FilterGroup[] {
  let source = query.trim();
  if (!source) {
    return [];
  }
  if (!source.startsWith('(')) {
    // A single bare condition is accepted; a bare chain is ambiguous
    if (/\s(and|or)\s/i.test(source)) {
      fail('each condition in a chain needs parentheses', query);
    }
    source = `(${source})`;
  }

  const all: QueryV3Condition[] = [];
  const either: QueryV3FilterGroup[] = [];
  for (const clause of toClauses(new Parser(source).parse(), query)) {
    const single = clause.length === 1 ? clause[0] : asEqIn(clause);
    if (single) {
      all.push(single);
    } else {
      either.push({ type: 'OR', conditions: clause });
    }
  }

  return all.length > 0 ? [{ type: 'AND', conditions: all }, ...either] : either;
}
