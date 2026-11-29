/**
 * HTTP Transport implementation for Fireberry API
 * Uses direct HTTP requests with API key authentication
 */

import type {
  Transport,
  TransportRequestOptions,
  HTTPTransportConfig,
} from '../types/transport';
import type { QueryOptions, QueryResult } from '../types/query';
import type { FireberryRecord } from '../types/records';
import {
  FireberryError,
  FireberryErrorCode,
  createErrorFromResponse,
  createNetworkError,
} from '../errors';
import { wait } from '../utils/helpers';
import {
  MAX_PAGE_SIZE,
  QUERY_V3_ENDPOINT,
  buildQueryV3Body,
  formatRecords,
  hasMorePages,
  throwIfAborted,
  readQueryV3Page,
  type QueryPage,
} from '../query/v3';

/**
 * HTTP transport for API key-based communication
 */
export class HTTPTransport implements Transport {
  private readonly config: Required<HTTPTransportConfig>;

  constructor(config: HTTPTransportConfig) {
    this.config = {
      apiKey: config.apiKey,
      baseUrl: config.baseUrl || 'https://api.fireberry.com',
      timeout: config.timeout || 30000,
      retryOn429: config.retryOn429 ?? true,
      maxRetries: config.maxRetries || 120,
      retryDelay: config.retryDelay || 1000,
    };
  }

  getType(): 'http' {
    return 'http';
  }

  async request<T = unknown>(options: TransportRequestOptions): Promise<T> {
    const { method, endpoint, query: queryParams, body, headers: customHeaders, signal } = options;

    // Build URL
    let url = `${this.config.baseUrl}${endpoint}`;

    // Add query parameters if any
    if (queryParams && Object.keys(queryParams).length > 0) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(queryParams)) {
        if (value !== undefined && value !== null) {
          params.set(key, String(value));
        }
      }
      url += `?${params.toString()}`;
    }

    // Build headers
    const headers: Record<string, string> = {
      Accept: 'application/json',
      tokenid: this.config.apiKey,
      ...customHeaders,
    };

    if (body) {
      headers['Content-Type'] = 'application/json';
    }

    // Build fetch options
    const fetchOptions: RequestInit = {
      method,
      headers,
      signal,
    };

    if (body) {
      fetchOptions.body = JSON.stringify(body);
    }

    // Execute with retry logic
    return this.executeWithRetry<T>(url, fetchOptions);
  }

  async query(options: QueryOptions): Promise<QueryResult> {
    const {
      fields,
      limit,
      page = 1,
      pageSize = MAX_PAGE_SIZE,
      autoPage = options.page === undefined,
      responseFormat,
    } = options;
    const request = { ...options, sortBy: options.sortBy ?? 'modifiedon' };

    // If autoPage is true, fetch all pages
    let records: Record<string, unknown>[];
    if (autoPage) {
      records = await this.queryAllPages(request);
    } else {
      const size = Math.min(pageSize, limit || MAX_PAGE_SIZE);
      records = (await this.queryPage(request, page, size)).records;
    }

    records = formatRecords(records, fields, responseFormat);

    return {
      records,
      total: records.length,
      success: true,
    };
  }

  /** One page of v3 records, unformatted */
  async queryPage(options: QueryOptions, pageNumber: number, pageSize: number): Promise<QueryPage> {
    const { signal } = options;
    const body = buildQueryV3Body({ sortBy: 'modifiedon', ...options }, pageNumber, pageSize);
    const response = await this.request({
      method: 'POST',
      endpoint: QUERY_V3_ENDPOINT,
      body,
      signal,
    });
    return readQueryV3Page(response);
  }

  async createRecord(
    objectType: string,
    data: FireberryRecord,
    signal?: AbortSignal
  ): Promise<FireberryRecord> {
    const response = await this.request<{
      success: boolean;
      record: FireberryRecord;
      _id?: string;
    }>({
      method: 'POST',
      endpoint: `/api/v2/record/${objectType}`,
      body: data,
      signal,
    });

    return response.record;
  }

  async updateRecord(
    objectType: string,
    recordId: string,
    data: FireberryRecord,
    signal?: AbortSignal
  ): Promise<FireberryRecord> {
    const response = await this.request<{
      success: boolean;
      record: FireberryRecord;
      _id?: string;
    }>({
      method: 'PUT',
      endpoint: `/api/v2/record/${objectType}/${recordId}`,
      body: data,
      signal,
    });

    return response.record;
  }

  async deleteRecord(
    objectType: string,
    recordId: string,
    signal?: AbortSignal
  ): Promise<{ success: boolean; id: string }> {
    // Note: Delete uses /api/record (not /api/v2/record)
    await this.request({
      method: 'DELETE',
      endpoint: `/api/record/${objectType}/${recordId}`,
      signal,
    });

    return {
      success: true,
      id: recordId,
    };
  }

  async batchCreate(
    objectType: string,
    records: FireberryRecord[],
    signal?: AbortSignal
  ): Promise<{ success: boolean; data: unknown[]; count: number }> {
    const response = await this.request<{ data?: unknown[] }>({
      method: 'POST',
      endpoint: `/api/v3/record/${objectType}/batch/create`,
      body: { data: records },
      signal,
    });

    const data = response.data || [];
    const dataArray = Array.isArray(data) ? data : [data];

    return {
      success: true,
      data: dataArray,
      count: dataArray.length,
    };
  }

  async batchUpdate(
    objectType: string,
    records: Array<{ id: string; record: FireberryRecord }>,
    signal?: AbortSignal
  ): Promise<{ success: boolean; data: unknown[]; count: number }> {
    const response = await this.request<{ data?: unknown[] }>({
      method: 'POST',
      endpoint: `/api/v3/record/${objectType}/batch/update`,
      body: { data: records },
      signal,
    });

    const data = response.data || [];
    const dataArray = Array.isArray(data) ? data : [data];

    return {
      success: true,
      data: dataArray,
      count: dataArray.length,
    };
  }

  async batchDelete(
    objectType: string,
    recordIds: string[],
    signal?: AbortSignal
  ): Promise<{ success: boolean; ids: string[]; count: number }> {
    await this.request({
      method: 'POST',
      endpoint: `/api/v3/record/${objectType}/batch/delete`,
      body: { data: recordIds },
      signal,
    });

    return {
      success: true,
      ids: recordIds,
      count: recordIds.length,
    };
  }

  private async queryAllPages(options: QueryOptions): Promise<Record<string, unknown>[]> {
    const { limit, signal } = options;
    const pageSize = Math.min(options.pageSize ?? MAX_PAGE_SIZE, limit || MAX_PAGE_SIZE, MAX_PAGE_SIZE);
    const allRecords: Record<string, unknown>[] = [];

    for (let pageNumber = 1; ; pageNumber++) {
      throwIfAborted(signal);
      const result = await this.queryPage(options, pageNumber, pageSize);
      throwIfAborted(signal);
      allRecords.push(...result.records);

      // Check if we've reached the limit
      if (limit && allRecords.length >= limit) {
        allRecords.splice(limit);
        break;
      }

      if (!hasMorePages(result, pageSize)) {
        break;
      }
    }

    return allRecords;
  }

  /**
   * Executes a fetch request with retry logic for 429 errors and timeouts
   * Implements exponential backoff for timeout duration
   */
  private async executeWithRetry<T>(
    url: string,
    options: RequestInit,
    retryCount = 0
  ): Promise<T> {
    try {
      // Calculate timeout with exponential backoff
      // Start with base timeout, double on each retry, cap at 5 minutes (300000ms)
      const maxTimeout = 300000; // 5 minutes
      const currentTimeout = Math.min(
        this.config.timeout * Math.pow(2, retryCount),
        maxTimeout
      );

      // Create timeout controller
      const timeoutController = new AbortController();
      const timeoutId = setTimeout(() => {
        timeoutController.abort();
      }, currentTimeout);

      // Combine signals if external signal provided
      const combinedSignal = options.signal
        ? this.combineSignals([options.signal, timeoutController.signal])
        : timeoutController.signal;

      const response = await fetch(url, {
        ...options,
        signal: combinedSignal,
      });

      clearTimeout(timeoutId);

      // Handle rate limiting
      if (response.status === 429 && this.config.retryOn429) {
        if (retryCount < this.config.maxRetries) {
          // Wait before retrying
          await wait(this.config.retryDelay);
          return this.executeWithRetry<T>(url, options, retryCount + 1);
        }
        throw new FireberryError('Rate limit exceeded after max retries', {
          code: FireberryErrorCode.RATE_LIMITED,
          statusCode: 429,
          context: { retryCount },
        });
      }

      // Parse response
      let body: unknown;
      const contentType = response.headers.get('content-type');
      if (contentType?.includes('application/json')) {
        body = await response.json();
      } else {
        body = await response.text();
      }

      // Handle errors
      if (!response.ok) {
        throw createErrorFromResponse(response, body);
      }

      return body as T;
    } catch (error) {
      // Handle abort/timeout
      if (error instanceof Error && error.name === 'AbortError') {
        // Check if this was caused by external abort signal (user cancellation)
        if (options.signal?.aborted) {
          throw createNetworkError(error);
        }

        // Otherwise it's a timeout - treat as rate limit and retry if enabled
        if (this.config.retryOn429 && retryCount < this.config.maxRetries) {
          // Wait before retrying
          await wait(this.config.retryDelay);
          return this.executeWithRetry<T>(url, options, retryCount + 1);
        }

        throw new FireberryError('Request timeout after max retries', {
          code: FireberryErrorCode.TIMEOUT,
          context: { retryCount },
        });
      }

      // Re-throw FireberryError
      if (error instanceof FireberryError) {
        throw error;
      }

      // Wrap other errors
      throw createNetworkError(error as Error);
    }
  }

  /**
   * Combines multiple abort signals into one
   */
  private combineSignals(signals: AbortSignal[]): AbortSignal {
    const controller = new AbortController();

    for (const signal of signals) {
      if (signal.aborted) {
        controller.abort();
        break;
      }
      signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    return controller.signal;
  }
}
