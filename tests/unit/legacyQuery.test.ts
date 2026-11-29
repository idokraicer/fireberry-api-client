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

  // The legacy endpoint applied a chain's first operator to all of it; that was a bug, not kept
  describe('grouping', () => {
    it('binds and tighter than or: a or b and c is a or (b and c)', () => {
      expect(legacyQueryToFilter('(a = 1) or (b = 2) and (c = 3)')).toEqual([
        { type: 'OR', conditions: [eq('a', '1'), eq('b', '2')] },
        { type: 'OR', conditions: [eq('a', '1'), eq('c', '3')] },
      ]);
    });

    it('reads a and b or c as (a and b) or c', () => {
      expect(legacyQueryToFilter('(a = 1) and (b = 2) or (c = 3)')).toEqual([
        { type: 'OR', conditions: [eq('a', '1'), eq('c', '3')] },
        { type: 'OR', conditions: [eq('b', '2'), eq('c', '3')] },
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

    // v3 honored 100 filter groups live, so ordinary mixed queries must not be rejected
    it('converts three three-condition alternatives', () => {
      const all = (p: string) => `(${p}1 = 1) and (${p}2 = 1) and (${p}3 = 1)`;
      expect(legacyQueryToFilter(['a', 'b', 'c'].map(all).join(' or '))).toHaveLength(27);
    });

    it('fails when expansion passes the cap', () => {
      const pair = (i: number) => `((a${i} = 1) and (b${i} = 1))`;
      const query = Array.from({ length: 7 }, (_, i) => pair(i)).join(' or '); // 2^7 groups
      expect(() => legacyQueryToFilter(query)).toThrow(/too many/i);
    });

    it('does not cap a long chain that needs no expansion', () => {
      const query = Array.from({ length: 40 }, (_, i) => `(f${i} = 1)`).join(' and ');
      expect(legacyQueryToFilter(query)[0].conditions).toHaveLength(40);
    });
  });

  describe('date values', () => {
    const only = (query: string) => legacyQueryToFilter(query)[0].conditions;
    const on = (operator: string, value: string) => ({ fieldName: 'modifiedon', operator, value });

    // A value with a time is an instant, compared exactly
    it.each([['=', 'eq'], ['!=', 'ne'], ['>', 'gt'], ['>=', 'ge'], ['<', 'lt'], ['<=', 'le']])(
      'keeps %s with a time exact',
      (symbol, operator) => {
        expect(only(`(modifiedon ${symbol} 2026-03-22T15:44:28)`)).toEqual([on(operator, '2026-03-22T15:44:28')]);
      },
    );

    // A value without a time means the whole day
    it('reads = day as anywhere inside that day', () => {
      expect(only('(modifiedon = 2026-03-22)')).toEqual([on('ge', '2026-03-22'), on('lt', '2026-03-23')]);
    });

    it('reads != day as outside that day, including empty dates', () => {
      expect(legacyQueryToFilter('(modifiedon != 2026-03-22)')).toEqual([
        {
          type: 'OR',
          conditions: [on('lt', '2026-03-22'), on('ge', '2026-03-23'), { fieldName: 'modifiedon', operator: 'is-null' }],
        },
      ]);
    });

    it('reads > day as after that day, across a year end', () => {
      expect(only('(modifiedon > 2026-12-31)')).toEqual([on('ge', '2027-01-01')]);
    });

    it('reads <= day as including that day', () => {
      expect(only('(modifiedon <= 2026-03-22)')).toEqual([on('lt', '2026-03-23')]);
    });

    it.each([['>=', 'ge'], ['<', 'lt']])('leaves %s day as is', (symbol, operator) => {
      expect(only(`(modifiedon ${symbol} 2026-03-22)`)).toEqual([on(operator, '2026-03-22')]);
    });

    it('leaves numbers alone', () => {
      expect(only('(revenue > 2026)')).toEqual([{ fieldName: 'revenue', operator: 'gt', value: '2026' }]);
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

  describe('QueryBuilder output', () => {
    const builder = () => new QueryBuilder().objectType(1);
    const filterOf = (b: QueryBuilder) => legacyQueryToFilter(b.build());

    it('keeps whereIn as one set after and()', () => {
      const built = builder().where('a').contains('x (y)').and().whereIn('statuscode', [1, 2]);
      expect(filterOf(built)).toEqual([
        {
          type: 'AND',
          conditions: [
            { fieldName: 'a', operator: 'start-with', value: '%x (y)' },
            { fieldName: 'statuscode', operator: 'eq-in', value: ['1', '2'] },
          ],
        },
      ]);
    });

    it.each([
      ['whereIds', () => builder().whereIds(['x', 'y']).and().where('s').equals(1)],
      ['in()', () => builder().where('accountid').in(['x', 'y']).and().where('s').equals(1)],
    ])('keeps %s as one set before and()', (_name, build) => {
      expect(filterOf(build())).toEqual([
        {
          type: 'AND',
          conditions: [{ fieldName: 'accountid', operator: 'eq-in', value: ['x', 'y'] }, eq('s', '1')],
        },
      ]);
    });

    it('parenthesizes an IN list in build()', () => {
      expect(builder().whereIn('s', [1, 2]).build()).toBe('((s = 1) or (s = 2))');
      expect(builder().whereIn('s', [1]).build()).toBe('(s = 1)');
    });

    it('joins with and when no operator was given', () => {
      const built = builder().where('a').equals(1).where('b').equals(2).whereDate('d').between('2026-01-01', '2026-01-31');
      expect(built.build()).toBe('(a = 1) and (b = 2) and (d >= 2026-01-01) and (d < 2026-02-01)');
    });

    it('applies or() to the date helper that follows it', () => {
      const built = builder().where('a').equals(1).or().whereDate('d').between('2026-01-01', '2026-01-31');
      expect(built.build()).toBe('(a = 1) or (d >= 2026-01-01) and (d < 2026-02-01)');
    });

    it('keeps the case of and / or and literal quotes inside values', () => {
      const built = builder().where('a').equals('Black AND White Or Grey').where('b').equals("'quoted'");
      expect(filterOf(built)[0].conditions).toEqual([eq('a', 'Black AND White Or Grey'), eq('b', "'quoted'")]);
    });
  });

});
