/**
 * SDK Transport implementation for Fireberry SDK
 * Uses iframe messaging through the @fireberry/sdk package
 */

import type {
  Transport,
  TransportRequestOptions,
  SDKTransportConfig,
} from '../types/transport';
import type { QueryOptions, QueryResult } from '../types/query';
import type { FireberryRecord } from '../types/records';
import type { FireberrySDKClient } from '../types/sdk';
import { FireberryError, FireberryErrorCode } from '../errors';
import { chunkArray } from '../utils/helpers';
import { queryV3ViaSDK } from '../query/sdkV3';
import { MAX_PAGE_SIZE, buildQueryV3Body, formatRecords, hasMorePages, throwIfAborted, type QueryPage } from '../query/v3';

/** Maximum records per batch operation */
const BATCH_SIZE = 20;

/**
 * SDK transport for iframe messaging-based communication
 */
export class SDKTransport implements Transport {
  private readonly sdk: FireberrySDKClient;

  constructor(config: SDKTransportConfig) {
    this.sdk = config.sdk;
  }

  getType(): 'sdk' {
    return 'sdk';
  }

  async request<T = unknown>(_options: TransportRequestOptions): Promise<T> {
    throw new FireberryError(
      'Raw request() is not supported in SDK mode. Use specific methods like query(), createRecord(), etc.',
      {
        code: FireberryErrorCode.INVALID_REQUEST,
      }
    );
  }

  async query(options: QueryOptions): Promise<QueryResult> {
    const {
      fields,
      sortBy = 'modifiedon',
      limit,
      page = 1,
      pageSize = MAX_PAGE_SIZE,
      autoPage = options.page === undefined,
      responseFormat,
    } = options;
    const request = { ...options, sortBy };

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
    const body = buildQueryV3Body(options, pageNumber, pageSize);
    const { response, page } = await queryV3ViaSDK(this.sdk.api, body);

    if (!page) {
      throw new FireberryError(
        response.error?.data?.Message || response.error?.statusText || 'SDK query failed',
        {
          code: FireberryErrorCode.SERVER_ERROR,
          statusCode: response.error?.status,
          context: { response },
        }
      );
    }

    return page;
  }

  async createRecord(
    objectType: string,
    data: FireberryRecord,
    signal?: AbortSignal
  ): Promise<FireberryRecord> {
    // Check for abort
    if (signal?.aborted) {
      throw new FireberryError('Request aborted', {
        code: FireberryErrorCode.NETWORK_ERROR,
      });
    }

    const response = await this.sdk.api.create(objectType, data);

    if (!response.success && response.error) {
      throw new FireberryError(
        response.error.data?.Message || response.error.statusText || 'SDK create failed',
        {
          code: FireberryErrorCode.SERVER_ERROR,
          statusCode: response.error.status,
          context: { response },
        }
      );
    }

    return response.data as FireberryRecord;
  }

  async updateRecord(
    objectType: string,
    recordId: string,
    data: FireberryRecord,
    signal?: AbortSignal
  ): Promise<FireberryRecord> {
    // Check for abort
    if (signal?.aborted) {
      throw new FireberryError('Request aborted', {
        code: FireberryErrorCode.NETWORK_ERROR,
      });
    }

    const response = await this.sdk.api.update(objectType, recordId, data);

    if (!response.success && response.error) {
      throw new FireberryError(
        response.error.data?.Message || response.error.statusText || 'SDK update failed',
        {
          code: FireberryErrorCode.SERVER_ERROR,
          statusCode: response.error.status,
          context: { response },
        }
      );
    }

    return response.data as FireberryRecord;
  }

  async deleteRecord(
    objectType: string,
    recordId: string,
    signal?: AbortSignal
  ): Promise<{ success: boolean; id: string }> {
    // Check for abort
    if (signal?.aborted) {
      throw new FireberryError('Request aborted', {
        code: FireberryErrorCode.NETWORK_ERROR,
      });
    }

    const response = await this.sdk.api.delete(objectType, recordId);

    if (!response.success && response.error) {
      throw new FireberryError(
        response.error.data?.Message || response.error.statusText || 'SDK delete failed',
        {
          code: FireberryErrorCode.SERVER_ERROR,
          statusCode: response.error.status,
          context: { response },
        }
      );
    }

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
    const batches = chunkArray(records, BATCH_SIZE);
    const allResponses: unknown[] = [];

    for (const batch of batches) {
      // Check for abort
      if (signal?.aborted) {
        break;
      }

      // SDK doesn't have native batch operations, so we create records one by one
      // This is less efficient but maintains consistency
      const batchPromises = batch.map((record) => this.createRecord(objectType, record, signal));
      const batchResults = await Promise.all(batchPromises);
      allResponses.push(...batchResults);
    }

    return {
      success: true,
      data: allResponses,
      count: allResponses.length,
    };
  }

  async batchUpdate(
    objectType: string,
    records: Array<{ id: string; record: FireberryRecord }>,
    signal?: AbortSignal
  ): Promise<{ success: boolean; data: unknown[]; count: number }> {
    const batches = chunkArray(records, BATCH_SIZE);
    const allResponses: unknown[] = [];

    for (const batch of batches) {
      // Check for abort
      if (signal?.aborted) {
        break;
      }

      // SDK doesn't have native batch operations, so we update records one by one
      const batchPromises = batch.map((item) =>
        this.updateRecord(objectType, item.id, item.record, signal)
      );
      const batchResults = await Promise.all(batchPromises);
      allResponses.push(...batchResults);
    }

    return {
      success: true,
      data: allResponses,
      count: allResponses.length,
    };
  }

  async batchDelete(
    objectType: string,
    recordIds: string[],
    signal?: AbortSignal
  ): Promise<{ success: boolean; ids: string[]; count: number }> {
    const batches = chunkArray(recordIds, BATCH_SIZE);
    const allDeletedIds: string[] = [];

    for (const batch of batches) {
      // Check for abort
      if (signal?.aborted) {
        break;
      }

      // SDK doesn't have native batch operations, so we delete records one by one
      const batchPromises = batch.map((id) => this.deleteRecord(objectType, id, signal));
      await Promise.all(batchPromises);
      allDeletedIds.push(...batch);
    }

    return {
      success: true,
      ids: allDeletedIds,
      count: allDeletedIds.length,
    };
  }

  private async queryAllPages(options: QueryOptions): Promise<Record<string, unknown>[]> {
    const { limit, signal } = options;
    const pageSize = Math.min(options.pageSize ?? MAX_PAGE_SIZE, limit || MAX_PAGE_SIZE, MAX_PAGE_SIZE);
    const allRecords: Record<string, unknown>[] = [];

    for (let pageNumber = 1; ; pageNumber++) {
      throwIfAborted(signal);
      const page = await this.queryPage(options, pageNumber, pageSize);
      throwIfAborted(signal);
      allRecords.push(...page.records);

      if (limit && allRecords.length >= limit) {
        allRecords.splice(limit);
        break;
      }

      if (!hasMorePages(page, pageSize)) {
        break;
      }
    }

    return allRecords;
  }
}
