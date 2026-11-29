import { describe, it, expect } from 'vitest';
import { legacyQueryToFilter } from '../../src/query/legacyQuery';
import { escapeQueryValue, QueryBuilder } from '../../src/utils/queryBuilder';
import { FireberryError } from '../../src/errors';

const eq = (fieldName: string, value: string) => ({ fieldName, operator: 'eq', value });

describe('legacyQueryToFilter', () => {
  it('returns no groups for an empty query', () => {
    expect(legacyQueryToFilter('')).toEqual([]);
    expect(legacyQueryToFilter('   ')).toEqual([]);
  });

  it('maps every legacy operator', () => {
    const query =
      '(a = 1) and (b != 2) and (c < 3) and (d > 4) and (e <= 5) and (f >= 6) and (g start-with %x) and (h not-start-with y) and (i is-null) and (j is-not-null)';
    expect(legacyQueryToFilter(query)).toEqual([
      {
        type: 'AND',
        conditions: [
          eq('a', '1'),
          { fieldName: 'b', operator: 'ne', value: '2' },
          { fieldName: 'c', operator: 'lt', value: '3' },
          { fieldName: 'd', operator: 'gt', value: '4' },
          { fieldName: 'e', operator: 'le', value: '5' },
          { fieldName: 'f', operator: 'ge', value: '6' },
          { fieldName: 'g', operator: 'start-with', value: '%x' },
          { fieldName: 'h', operator: 'not-start-with', value: 'y' },
          { fieldName: 'i', operator: 'is-null' },
          { fieldName: 'j', operator: 'is-not-null' },
        ],
      },
    ]);
  });

  // Verified live against the legacy endpoint: the first operator of a chain applies to all of it
  describe('grouping', () => {
    const ids = (query: string) => legacyQueryToFilter(query);

    it('reads a or b and c as a or b or c', () => {
      expect(ids('(a = 1) or (b = 2) and (c = 3)')).toEqual([
        { type: 'OR', conditions: [eq('a', '1'), eq('b', '2'), eq('c', '3')] },
      ]);
    });

    it('reads a and b or c as a and b and c', () => {
      expect(ids('(a = 1) and (b = 2) or (c = 3)')).toEqual([
        { type: 'AND', conditions: [eq('a', '1'), eq('b', '2'), eq('c', '3')] },
      ]);
    });

    it('decides the operator separately at each parenthesis level', () => {
      expect(ids('((a = 1) or (b = 2)) and (c = 3) or (d = 4)')).toEqual([
        { type: 'AND', conditions: [eq('c', '3'), eq('d', '4')] },
        { type: 'OR', conditions: [eq('a', '1'), eq('b', '2')] },
      ]);
    });

    it('honours parentheses', () => {
      expect(legacyQueryToFilter('((a = 1) or (b = 2)) and (c = 3)')).toEqual([
        { type: 'AND', conditions: [eq('c', '3')] },
        { type: 'OR', conditions: [eq('a', '1'), eq('b', '2')] },
      ]);
    });

    it('expands (a and b) or (c and d) into AND of OR groups', () => {
      expect(legacyQueryToFilter('((a = 1) and (b = 2)) or ((c = 3) and (d = 4))')).toEqual([
        { type: 'OR', conditions: [eq('a', '1'), eq('c', '3')] },
        { type: 'OR', conditions: [eq('a', '1'), eq('d', '4')] },
        { type: 'OR', conditions: [eq('b', '2'), eq('c', '3')] },
        { type: 'OR', conditions: [eq('b', '2'), eq('d', '4')] },
      ]);
    });

    it('turns a same-field OR of equals into eq-in', () => {
      expect(legacyQueryToFilter("(id = 'a') or (id = 'b') or (id = 'c')")).toEqual([
        { type: 'AND', conditions: [{ fieldName: 'id', operator: 'eq-in', value: ['a', 'b', 'c'] }] },
      ]);
    });

    it('fails when expansion passes the cap', () => {
      const pair = (i: number) => `((a${i} = 1) and (b${i} = 1))`;
      const query = Array.from({ length: 5 }, (_, i) => pair(i)).join(' or '); // 2^5 groups
      expect(() => legacyQueryToFilter(query)).toThrow(/too many/i);
    });

    it('does not cap a long chain that needs no expansion', () => {
      const query = Array.from({ length: 40 }, (_, i) => `(f${i} = 1)`).join(' and ');
      expect(legacyQueryToFilter(query)[0].conditions).toHaveLength(40);
    });
  });

  // Legacy `>`, `=` and `!=` compare the day only; `<`, `<=` and `>=` use the time
  describe('date values keep their legacy meaning', () => {
    const only = (query: string) => legacyQueryToFilter(query)[0].conditions;

    it.each([
      '2026-03-22',
      '2026-03-22T15:44:28',
      "'2026-03-22T15:44:28.000Z'",
    ])('turns > %s into >= the next day', (value) => {
      expect(only(`(modifiedon > ${value})`)).toEqual([{ fieldName: 'modifiedon', operator: 'ge', value: '2026-03-23' }]);
    });

    it('rolls over a month end', () => {
      expect(only('(createdon > 2026-12-31)')[0].value).toBe('2027-01-01');
    });

    // v3 `ne` with a date never matches and an OR of date `eq` over-matches, so use ranges
    it.each(['2026-03-22T15:44:28', '2026-03-22'])('turns = %s into a whole-day range', (value) => {
      expect(only(`(modifiedon = ${value})`)).toEqual([
        { fieldName: 'modifiedon', operator: 'ge', value: '2026-03-22' },
        { fieldName: 'modifiedon', operator: 'lt', value: '2026-03-23' },
      ]);
    });

    it('turns != into outside that day, keeping empty dates as legacy did', () => {
      expect(legacyQueryToFilter('(modifiedon != 2026-03-22)')).toEqual([
        {
          type: 'OR',
          conditions: [
            { fieldName: 'modifiedon', operator: 'lt', value: '2026-03-22' },
            { fieldName: 'modifiedon', operator: 'ge', value: '2026-03-23' },
            { fieldName: 'modifiedon', operator: 'is-null' },
          ],
        },
      ]);
    });

    it.each(['<', '<=', '>='])('leaves %s untouched', (legacy) => {
      expect(only(`(modifiedon ${legacy} 2026-03-22T15:44:28)`)[0].value).toBe('2026-03-22T15:44:28');
    });

    it('leaves numbers and text alone', () => {
      expect(only('(revenue > 2026)')).toEqual([{ fieldName: 'revenue', operator: 'gt', value: '2026' }]);
    });

    it('expands an OR of two days into ranges', () => {
      const groups = legacyQueryToFilter('(d = 2026-01-01) or (d = 2026-02-01)');
      expect(groups).toHaveLength(4);
      expect(groups.every((g) => g.type === 'OR' && g.conditions.every((c) => c.operator === 'ge' || c.operator === 'lt'))).toBe(true);
    });
  });

  describe('values', () => {
    it.each([
      'Acme (Israel)',
      'Black and White',
      'this or that',
      'back\\slash',
      '50% off) and (statuscode = 1',
      'שלום עולם',
    ])('round-trips escapeQueryValue(%j)', (value) => {
      const [group] = legacyQueryToFilter(`(name = ${escapeQueryValue(value)})`);
      expect(group.conditions).toEqual([eq('name', value)]);
    });

    it('strips the single quotes around a quoted value', () => {
      expect(legacyQueryToFilter("(id = 'abc-1')")[0].conditions).toEqual([eq('id', 'abc-1')]);
    });

    it('keeps balanced parentheses and the word and inside a raw value', () => {
      expect(legacyQueryToFilter('(name = Black and White (Ltd))')[0].conditions).toEqual([
        eq('name', 'Black and White (Ltd)'),
      ]);
    });

    it('accepts a single condition without parentheses', () => {
      expect(legacyQueryToFilter('statuscode = 1')[0].conditions).toEqual([eq('statuscode', '1')]);
    });
  });

  describe('errors', () => {
    it.each([
      ['(name like %a%)', /like/],
      ["(id in ('1','2'))", /in/],
      ['(a = 1) (b = 2)', /and.*or/i],
      ['(a = 1) xor (b = 2)', /and.*or/i],
      ['((a = 1) or (b = 2)', /./],
      ['(a = 1))', /./],
      ['(a = )', /value/i],
      ['a = 1 and b = 2', /parenthes/i],
      ['(a is-null 5)', /value/i],
    ])('rejects %j', (query, message) => {
      expect(() => legacyQueryToFilter(query)).toThrow(FireberryError);
      expect(() => legacyQueryToFilter(query)).toThrow(message);
    });
  });

  it('converts everything QueryBuilder emits', () => {
    const built = new QueryBuilder()
      .objectType(1)
      .where('a').contains('x (y)')
      .and()
      .whereDate('createdon').between('2026-01-01', '2026-01-31')
      .and()
      .whereIn('statuscode', [1, 2])
      .build();
    expect(legacyQueryToFilter(built)).toEqual([
      {
        type: 'AND',
        conditions: [
          { fieldName: 'a', operator: 'start-with', value: '%x (y)' },
          { fieldName: 'createdon', operator: 'ge', value: '2026-01-01' },
          { fieldName: 'createdon', operator: 'lt', value: '2026-02-01' },
          // whereIn emits a bare OR chain, so after `and` it is ANDed, as on the legacy endpoint
          eq('statuscode', '1'),
          eq('statuscode', '2'),
        ],
      },
    ]);
  });

  it('turns a whereIn on its own into eq-in', () => {
    const built = new QueryBuilder().objectType(1).whereIn('statuscode', [1, 2]).build();
    expect(legacyQueryToFilter(built)[0].conditions).toEqual([
      { fieldName: 'statuscode', operator: 'eq-in', value: ['1', '2'] },
    ]);
  });
});
