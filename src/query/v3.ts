/**
 * Query v3 request building and response handling, shared by the HTTP and SDK paths
 */
import { FireberryError, FireberryErrorCode } from '../errors';
import type { QueryOptions, QueryV3Body, ResponseFormat } from '../types/query';
import { legacyQueryToFilter } from './legacyQuery';

export const QUERY_V3_ENDPOINT = '/api/v3/query';
export const MAX_PAGE_SIZE = 500;

export interface QueryPage {
  records: Record<string, unknown>[];
  /** Undefined when the response does not say */
  isLastPage?: boolean;
}

/** `'a, b'` or `['a', 'b']` as a list of names; `['*']` when nothing is selected */
export function toFieldNames(fields: string | string[] | undefined): string[] {
  const names = (Array.isArray(fields) ? fields : (fields ?? '').split(','))
    .map((name) => name.trim())
    .filter(Boolean);
  return names.length > 0 ? names : ['*'];
}

export function buildQueryV3Body(
  options: Pick<QueryOptions, 'objectType' | 'fields' | 'query' | 'filter' | 'sortBy' | 'sortType'>,
  pageNumber: number,
  pageSize: number,
): QueryV3Body {
  const { objectType, fields, query, filter, sortBy, sortType = 'desc' } = options;
  const groups = [...legacyQueryToFilter(query ?? ''), ...(filter ?? [])];
  const numericType = Number(objectType);

  return {
    objectType: Number.isFinite(numericType) ? numericType : objectType,
    fields: toFieldNames(fields).map((name) => ({ name })),
    ...(groups.length > 0 ? { filter: groups } : {}),
    ...(sortBy ? { orderBy: [{ name: sortBy, order: sortType }] } : {}),
    pageNumber,
    pageSize: Math.min(pageSize, MAX_PAGE_SIZE),
  };
}

/**
 * Reads records from a v3 response body. The HTTP API answers `{data: [...], isLastPage}`.
 * A response without a record array is an error, never an empty result.
 */
export function readQueryV3Page(body: unknown): QueryPage {
  if (Array.isArray(body)) {
    return { records: body as Record<string, unknown>[] };
  }
  const response = (body ?? {}) as {
    data?: unknown;
    success?: boolean;
    message?: string;
    isLastPage?: boolean;
  };
  if (response.success === false) {
    throw new FireberryError(response.message || 'Query v3 request failed', {
      code: FireberryErrorCode.INVALID_REQUEST,
    });
  }
  if (!Array.isArray(response.data)) {
    throw new FireberryError('Unexpected Query v3 response: no data array', {
      code: FireberryErrorCode.SERVER_ERROR,
      context: { response: body },
    });
  }
  return {
    records: response.data as Record<string, unknown>[],
    isLastPage: response.isLastPage,
  };
}

/** A cancelled query fails rather than returning part of its records */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new FireberryError('Query aborted', { code: FireberryErrorCode.NETWORK_ERROR });
  }
}

/** Whether another page should be requested */
export function hasMorePages(page: QueryPage, pageSize: number): boolean {
  if (page.records.length === 0) {
    return false;
  }
  return page.isLastPage === undefined ? page.records.length >= pageSize : !page.isLastPage;
}

const UPPER_GUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
const V3_DATE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?Z$/;

function toLegacyValue(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  if (UPPER_GUID.test(value)) {
    return value.toLowerCase();
  }
  const date = V3_DATE.exec(value);
  if (date) {
    const [, seconds, fraction = ''] = date;
    return /[1-9]/.test(fraction) ? seconds + fraction : seconds;
  }
  return value;
}

/** Standard dropdowns whose field name has no `code` suffix (account, contact) */
const UNSUFFIXED_DROPDOWNS = new Set(['lostreason', 'salutation']);

/**
 * Legacy returns `''` for a dropdown label with no value, v3 returns `null`. Lookup names
 * stay `null` on both. `industry` labels `industrycode`, and `duplicaterecordcodename`
 * labels `duplicaterecordcode`.
 */
function isDropdownLabel(record: Record<string, unknown>, key: string): boolean {
  if (`${key}code` in record) {
    return true;
  }
  if (!key.endsWith('name')) {
    return false;
  }
  const stem = key.slice(0, -4);
  if (UNSUFFIXED_DROPDOWNS.has(stem) || `${stem}code` in record) {
    return true;
  }
  return stem in record && (stem.endsWith('code') || typeof record[stem] === 'number');
}

/**
 * With `responseFormat: 'legacy'` (default) records look like the legacy endpoint's:
 * only the requested fields, lower-case GUIDs, dates without `Z`, no `_id`.
 * For `*` there is no requested list, so only `_id` is dropped.
 */
export function formatRecords(
  records: Record<string, unknown>[],
  fields: string | string[] | undefined,
  responseFormat: ResponseFormat = 'legacy',
): Record<string, unknown>[] {
  if (responseFormat === 'v3') {
    return records;
  }
  const names = toFieldNames(fields);
  const requested = names.includes('*') ? null : new Set(names.map((name) => name.toLowerCase()));

  return records.map((record) =>
    Object.fromEntries(
      Object.entries(record)
        .filter(([key]) => (requested ? requested.has(key.toLowerCase()) : key !== '_id'))
        .map(([key, value]) => [
          key,
          value === null && isDropdownLabel(record, key) ? '' : toLegacyValue(value),
        ]),
    ),
  );
}
