import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FireberryClient } from '../../src';
import { createSDKQueryBuilder } from '../../src/sdk';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const reply = (body: unknown) =>
  Promise.resolve({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(body),
  });

const page = (data: unknown[], isLastPage = true) => reply({ data, success: true, message: '', isLastPage });

const calls = () =>
  mockFetch.mock.calls.map(([url, init]) => ({
    path: new URL(url as string).pathname,
    body: JSON.parse((init as RequestInit).body as string),
  }));

const ID = '6FF5EC2B-617D-44DB-82DC-0394B7FDB274';
const OTHER = 'CCF2E8C0-0DE8-4EAE-A7FB-00685077382F';

const v3Record = {
  accountid: ID,
  ownerid: OTHER,
  ownername: 'Dana',
  statuscode: 2,
  status: 'Active',
  createdon: '2026-01-20T19:31:44.000Z',
  modifiedon: '2026-03-22T15:44:28.123Z',
  description: 'Ref 6FF5EC2B-617D-44DB-82DC-0394B7FDB274 KEEP',
  _id: ID,
};

describe('queries use Query v3', () => {
  let client: FireberryClient;

  beforeEach(() => {
    mockFetch.mockReset();
    client = new FireberryClient({ apiKey: 'k', retryOn429: false });
  });

  it('posts a v3 body to /api/v3/query', async () => {
    mockFetch.mockImplementation(() => page([]));
    await client.query({
      objectType: '1',
      fields: 'accountid, accountname',
      query: '(statuscode = 2)',
      sortBy: 'createdon',
      sortType: 'asc',
      autoPage: false,
      pageSize: 50,
      page: 3,
    });
    expect(calls()).toEqual([
      {
        path: '/api/v3/query',
        body: {
          objectType: 1,
          fields: [{ name: 'accountid' }, { name: 'accountname' }],
          filter: [{ type: 'AND', conditions: [{ fieldName: 'statuscode', operator: 'eq', value: '2' }] }],
          orderBy: [{ name: 'createdon', order: 'asc' }],
          pageNumber: 3,
          pageSize: 50,
        },
      },
    ]);
  });

  it('sorts by modifiedon desc by default and omits an empty filter', async () => {
    mockFetch.mockImplementation(() => page([]));
    await client.query({ objectType: '1', fields: ['accountid'] });
    expect(calls()[0].body.orderBy).toEqual([{ name: 'modifiedon', order: 'desc' }]);
    expect(calls()[0].body).not.toHaveProperty('filter');
    expect(calls()[0].body.pageSize).toBe(500);
  });

  it('appends raw v3 filter groups to the converted query', async () => {
    mockFetch.mockImplementation(() => page([]));
    const group = { type: 'AND' as const, conditions: [{ fieldName: 'ownerid', operator: 'userid' as const }] };
    await client.query({ objectType: '1', fields: ['accountid'], query: '(a = 1)', filter: [group] });
    expect(calls()[0].body.filter).toHaveLength(2);
    expect(calls()[0].body.filter[1]).toEqual(group);
  });

  it('rejects an unconvertible query before sending anything', async () => {
    await expect(client.query({ objectType: '1', query: '(a like b)' })).rejects.toThrow(/like/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('fails instead of returning nothing when the response has no data array', async () => {
    mockFetch.mockImplementation(() => reply({ success: true, data: { Data: [] } }));
    await expect(client.query({ objectType: '1', fields: ['accountid'] })).rejects.toThrow(/data/i);
  });

  it('fails when the API answers success: false', async () => {
    mockFetch.mockImplementation(() => reply({ success: false, message: 'Invalid field: nope' }));
    await expect(client.query({ objectType: '1', fields: ['nope'] })).rejects.toThrow(/Invalid field/);
  });

  describe('legacy response format (default)', () => {
    it('returns only requested fields, lower-case ids and legacy dates', async () => {
      mockFetch.mockImplementation(() => page([v3Record]));
      const { records } = await client.query({
        objectType: '1',
        fields: ['accountid', 'ownerid', 'statuscode', 'createdon', 'modifiedon', 'description'],
      });
      expect(records).toEqual([
        {
          accountid: ID.toLowerCase(),
          ownerid: OTHER.toLowerCase(),
          statuscode: 2,
          createdon: '2026-01-20T19:31:44',
          modifiedon: '2026-03-22T15:44:28.123',
          description: v3Record.description,
        },
      ]);
    });

    it('returns an empty label as "" like legacy, and keeps other nulls', async () => {
      mockFetch.mockImplementation(() =>
        page([
          {
            industrycode: null,
            industry: null,
            lostreason: null,
            lostreasonname: null,
            pcfsystemfield5code: null,
            pcfsystemfield5: null,
            primarycontactid: null,
            primarycontactname: null,
            pcfcontact: null,
            pcfcontactname: null,
            statuscode: 10,
            status: null,
            duplicaterecordcode: 1,
            duplicaterecordcodename: null,
            revenue: null,
          },
        ]),
      );
      const { records } = await client.query({ objectType: '1', fields: '*' });
      expect(records[0]).toEqual({
        industrycode: null,
        industry: '',
        lostreason: null,
        lostreasonname: '',
        pcfsystemfield5code: null,
        pcfsystemfield5: '',
        primarycontactid: null,
        primarycontactname: null,
        // a lookup without the id suffix stays null
        pcfcontact: null,
        pcfcontactname: null,
        statuscode: 10,
        status: '',
        duplicaterecordcode: 1,
        duplicaterecordcodename: '',
        revenue: null,
      });
    });

    it('keeps a label field that was requested', async () => {
      mockFetch.mockImplementation(() => page([v3Record]));
      const { records } = await client.query({ objectType: '1', fields: ['statuscode', 'status'] });
      expect(records[0]).toEqual({ statuscode: 2, status: 'Active' });
    });

    it("drops only _id for fields: '*'", async () => {
      mockFetch.mockImplementation(() => page([v3Record]));
      const { records } = await client.query({ objectType: '1', fields: '*' });
      expect(calls()[0].body.fields).toEqual([{ name: '*' }]);
      expect(records[0]).not.toHaveProperty('_id');
      expect(records[0].accountid).toBe(ID.toLowerCase());
      expect(records[0].ownername).toBe('Dana');
    });

    it("returns the raw v3 record with responseFormat: 'v3', per query or per client", async () => {
      mockFetch.mockImplementation(() => page([v3Record]));
      const perQuery = await client.query({ objectType: '1', fields: ['accountid'], responseFormat: 'v3' });
      expect(perQuery.records[0]).toEqual(v3Record);

      const raw = new FireberryClient({ apiKey: 'k', responseFormat: 'v3' });
      const perClient = await raw.query({ objectType: '1', fields: ['accountid'] });
      expect(perClient.records[0]).toEqual(v3Record);
    });

    it('does not share cached results between formats', async () => {
      mockFetch.mockImplementation(() => page([v3Record]));
      const cached = new FireberryClient({ apiKey: 'k', cacheQueryResults: true });
      await cached.query({ objectType: '1', fields: ['accountid'] });
      const raw = await cached.query({ objectType: '1', fields: ['accountid'], responseFormat: 'v3' });
      expect(raw.records[0].accountid).toBe(ID);
    });
  });

  describe('paging', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ accountid: String(i) }));

    it('stops on isLastPage without an extra request', async () => {
      mockFetch.mockImplementationOnce(() => page(rows(500), true));
      const result = await client.query({ objectType: '1', fields: ['accountid'] });
      expect(result.total).toBe(500);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('follows pages until isLastPage and respects limit', async () => {
      mockFetch.mockImplementationOnce(() => page(rows(500), false)).mockImplementationOnce(() => page(rows(500), false));
      const result = await client.query({ objectType: '1', fields: ['accountid'], limit: 600 });
      expect(result.total).toBe(600);
      expect(calls().map((c) => c.body.pageNumber)).toEqual([1, 2]);
    });

    it('keeps the stream page size fixed so a limit does not shift offsets', async () => {
      mockFetch.mockImplementationOnce(() => page(rows(100), false)).mockImplementationOnce(() => page(rows(100), false));
      let total = 0;
      for await (const batch of client.queryStream({ objectType: '1', fields: ['accountid'], pageSize: 100, limit: 150 })) {
        total += batch.records.length;
      }
      expect(total).toBe(150);
      expect(calls().map((c) => [c.path, c.body.pageNumber, c.body.pageSize])).toEqual([
        ['/api/v3/query', 1, 100],
        ['/api/v3/query', 2, 100],
      ]);
    });
  });

  // Shapes copied from GamFireberryBackup (supabase/functions and SyncService)
  describe('GamFireberryBackup query shapes', () => {
    it('OR chain of quoted ids from the missing-lookup fetch', async () => {
      mockFetch.mockImplementation(() => page([v3Record]));
      const ids = [ID.toLowerCase(), OTHER.toLowerCase()];
      const query = ids.map((id) => `(accountid = '${id}')`).join(' or ');
      const { records } = await client.query({ objectType: '1', fields: '*', query, pageSize: 50, autoPage: false });
      expect(calls()[0].body.filter).toEqual([
        { type: 'AND', conditions: [{ fieldName: 'accountid', operator: 'eq-in', value: ids }] },
      ]);
      // stored as fireberry_id and compared case-sensitively
      expect(records[0].accountid).toBe(ids[0]);
    });

    it('incremental window with quoted ISO timestamps', async () => {
      mockFetch.mockImplementation(() => page([]));
      const since = '2026-03-01T00:00:00.000Z';
      const until = '2026-03-02T00:00:00.000Z';
      await client.query({
        objectType: '1',
        fields: '*',
        query: `(modifiedon > '${since}') and (modifiedon < '${until}')`,
        autoPage: true,
        pageSize: 500,
      });
      expect(calls()[0].body.filter).toEqual([
        {
          type: 'AND',
          conditions: [
            { fieldName: 'modifiedon', operator: 'gt', value: since },
            { fieldName: 'modifiedon', operator: 'lt', value: until },
          ],
        },
      ]);
    });

    it('cursor page: inclusive bounds, ascending sort, legacy cursor string', async () => {
      mockFetch.mockImplementation(() => page([v3Record]));
      const cursor = '2026-03-22T15:44:28';
      const { records } = await client.query({
        objectType: '1',
        fields: '*',
        query: `(modifiedon >= '${cursor}') and (modifiedon <= '2026-04-01T00:00:00.000Z')`,
        sortBy: 'modifiedon',
        sortType: 'asc',
        autoPage: false,
        pageSize: 200,
      });
      expect(calls()[0].body.orderBy).toEqual([{ name: 'modifiedon', order: 'asc' }]);
      expect(calls()[0].body.filter[0].conditions[0]).toEqual({ fieldName: 'modifiedon', operator: 'ge', value: cursor });
      expect(records[0].createdon).toBe('2026-01-20T19:31:44');
      // lookup values become target_fireberry_id
      expect(records[0].ownerid).toBe(OTHER.toLowerCase());
    });
  });

  describe('pages', () => {
    const rows = (n: number) => Array.from({ length: n }, () => ({ accountid: 'x' }));

    it('returns only the page asked for with query({ page })', async () => {
      mockFetch.mockImplementationOnce(() => page(rows(500), false)).mockImplementation(() => page([]));
      await client.query({ objectType: '1', fields: ['accountid'], page: 3 });
      expect(calls().map((c) => c.body.pageNumber)).toEqual([3]);
    });

    it('returns only the page asked for with queryBuilder().page()', async () => {
      mockFetch.mockImplementationOnce(() => page(rows(10), false)).mockImplementation(() => page([]));
      await client.queryBuilder().objectType(1).select('accountid').limit(10).page(2).execute();
      expect(calls().map((c) => [c.body.pageNumber, c.body.pageSize])).toEqual([[2, 10]]);
    });

    it('does not fetch 500 records for first()', async () => {
      mockFetch.mockImplementationOnce(() => page(rows(1), false)).mockImplementation(() => page([]));
      await client.queryBuilder().objectType(1).select('accountid').first();
      expect(calls().map((c) => c.body.pageSize)).toEqual([1]);
    });

    it('rejects a cancelled auto-paged query instead of returning part of it', async () => {
      const controller = new AbortController();
      mockFetch.mockImplementation(() => {
        controller.abort();
        return page(rows(500), false);
      });
      await expect(
        client.query({ objectType: '1', fields: ['accountid'], signal: controller.signal }),
      ).rejects.toThrow(/abort/i);
    });
  });

  it('expands star without per-lookup metadata requests', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.endsWith('/metadata/records/7/fields')) {
        return reply({
          success: true,
          data: [
            { fieldName: 'noteid', label: 'n', systemFieldTypeId: 'x' },
            { fieldName: 'ownerid', label: 'o', systemFieldTypeId: 'a8fcdf65-91bc-46fd-82f6-1234758345a1' },
            { fieldName: 'deletedby', label: 'd', systemFieldTypeId: 'a8fcdf65-91bc-46fd-82f6-1234758345a1' },
          ],
        });
      }
      return page([]);
    });
    await client.query({ objectType: '7', fields: '*' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockFetch.mock.calls[1][1].body).fields).toEqual([{ name: 'noteid' }, { name: 'ownerid' }]);
  });

  it('upsert matches with a v3 filter, so key values need no escaping', async () => {
    mockFetch
      .mockImplementationOnce(() => page([{ accountid: ID }]))
      .mockImplementationOnce(() => reply({ success: true, record: { accountid: ID.toLowerCase() } }));
    await client.records.upsert('1', ['accountname'], { accountname: 'A) and (b = c' });
    const first = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(first.filter).toEqual([
      { type: 'AND', conditions: [{ fieldName: 'accountname', operator: 'eq', value: 'A) and (b = c' }] },
    ]);
    expect(new URL(mockFetch.mock.calls[1][0]).pathname).toContain(ID.toLowerCase());
  });

  it('upsert refuses an empty key value', async () => {
    await expect(client.records.upsert('1', ['email'], { email: '' })).rejects.toThrow(/email/);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('SDK mode uses sdk.api.v3.query', () => {
  const sdkWith = (v3Query?: ReturnType<typeof vi.fn>) => {
    const legacy = vi.fn();
    const api = {
      query: legacy,
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      ...(v3Query ? { v3: { query: v3Query } } : {}),
    };
    return { legacy, sdk: { api, context: {} } as never, api: api as never };
  };

  it('sends the v3 payload and normalizes the records', async () => {
    const v3 = vi.fn().mockResolvedValue({ success: true, data: { data: [v3Record], isLastPage: true } });
    const { sdk, legacy } = sdkWith(v3);
    const { records } = await new FireberryClient({ sdk }).query({ objectType: '1', fields: ['accountid'] });
    expect(v3).toHaveBeenCalledWith(expect.objectContaining({ objectType: 1, fields: [{ name: 'accountid' }] }));
    expect(records).toEqual([{ accountid: ID.toLowerCase() }]);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('accepts a bare record array as data', async () => {
    const v3 = vi.fn().mockResolvedValue({ success: true, data: [{ accountid: ID }] });
    const { records } = await new FireberryClient({ sdk: sdkWith(v3).sdk }).query({ objectType: '1', fields: ['accountid'] });
    expect(records).toEqual([{ accountid: ID.toLowerCase() }]);
    expect(v3).toHaveBeenCalledTimes(1);
  });

  it('streams through the SDK in SDK-only mode', async () => {
    const v3 = vi.fn().mockResolvedValue({ success: true, data: { data: [{ accountid: ID }], isLastPage: true } });
    const batches = [];
    for await (const batch of new FireberryClient({ sdk: sdkWith(v3).sdk }).queryStream({ objectType: '1', fields: ['accountid'] })) {
      batches.push(...batch.records);
    }
    expect(batches).toEqual([{ accountid: ID.toLowerCase() }]);
  });

  it('asks for a newer SDK instead of falling back to the legacy query', async () => {
    const { sdk, legacy } = sdkWith();
    await expect(new FireberryClient({ sdk }).query({ objectType: '1' })).rejects.toThrow(/0\.3\.0/);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('SDKQueryBuilder.execute queries v3 and keeps the data.Data shape', async () => {
    const v3 = vi.fn().mockResolvedValue({ success: true, requestId: 'r', data: { data: [v3Record], isLastPage: true } });
    const { api, legacy } = sdkWith(v3);
    const result = await createSDKQueryBuilder(api)(1).select('accountid').where('statuscode').equals(2).pageSize(10).execute();
    expect(v3).toHaveBeenCalledWith({
      objectType: 1,
      fields: [{ name: 'accountid' }],
      filter: [{ type: 'AND', conditions: [{ fieldName: 'statuscode', operator: 'eq', value: '2' }] }],
      pageNumber: 1,
      pageSize: 10,
    });
    expect(result.data).toEqual({ Data: [{ accountid: ID.toLowerCase() }] });
    expect(result.requestId).toBe('r');
    expect(legacy).not.toHaveBeenCalled();
  });
});
