import type { FireberryClient } from '../client';
import type {
  FireberryRecord,
  CreateOptions,
  UpdateOptions,
  DeleteOptions,
  UpsertOptions,
  UpsertResult,
} from '../types/records';
import { getObjectIdFieldName } from '../constants/objectIds';
import { FireberryError, FireberryErrorCode } from '../errors';

/**
 * Records API for CRUD operations on Fireberry records
 */
export class RecordsAPI {
  constructor(private readonly client: FireberryClient) {}

  /**
   * Creates a new record in Fireberry
   *
   * @param objectType - The object type ID (e.g., '1' for Account)
   * @param data - Record data to create
   * @param options - Optional settings
   * @returns Created record data
   *
   * @example
   * ```typescript
   * const result = await client.records.create('1', {
   *   accountname: 'New Account',
   *   emailaddress1: 'contact@example.com',
   * });
   * ```
   */
  async create(
    objectType: string | number,
    data: FireberryRecord,
    options?: CreateOptions,
  ): Promise<FireberryRecord> {
    const objectTypeStr = String(objectType);
    const transport = this.client.getTransport();

    const record = await transport.createRecord(objectTypeStr, data, options?.signal);

    // Smart cache invalidation
    this.client.invalidateCacheForMutation(objectTypeStr);

    return record;
  }

  /**
   * Updates an existing record in Fireberry
   *
   * @param objectType - The object type ID
   * @param recordId - The record ID to update
   * @param data - Record data to update
   * @param options - Optional settings
   * @returns Updated record data
   *
   * @example
   * ```typescript
   * const result = await client.records.update('1', 'abc123', {
   *   accountname: 'Updated Account Name',
   * });
   * ```
   */
  async update(
    objectType: string | number,
    recordId: string,
    data: FireberryRecord,
    options?: UpdateOptions,
  ): Promise<FireberryRecord> {
    const objectTypeStr = String(objectType);
    const transport = this.client.getTransport();

    const record = await transport.updateRecord(objectTypeStr, recordId, data, options?.signal);

    // Smart cache invalidation
    this.client.invalidateCacheForMutation(objectTypeStr);

    return record;
  }

  /**
   * Deletes a record from Fireberry
   *
   * @param objectType - The object type ID
   * @param recordId - The record ID to delete
   * @param options - Optional settings
   * @returns Success status
   *
   * @example
   * ```typescript
   * await client.records.delete('1', 'abc123');
   * ```
   */
  async delete(
    objectType: string | number,
    recordId: string,
    options?: DeleteOptions,
  ): Promise<{ success: boolean; id: string }> {
    const objectTypeStr = String(objectType);
    const transport = this.client.getTransport();

    const result = await transport.deleteRecord(objectTypeStr, recordId, options?.signal);

    // Smart cache invalidation
    this.client.invalidateCacheForMutation(objectTypeStr);

    return result;
  }

  /**
   * Upserts a record (creates if not exists, updates if exists)
   *
   * @param objectType - The object type ID
   * @param keyFields - Fields to use for matching existing records
   * @param data - Record data to upsert
   * @param options - Optional settings
   * @returns Upsert result with operation type and record data
   *
   * @example
   * ```typescript
   * const result = await client.records.upsert('1', ['emailaddress1'], {
   *   accountname: 'Acme Corp',
   *   emailaddress1: 'contact@acme.com',
   * });
   * console.log(result.operationType); // 'create' or 'update'
   * ```
   */
  async upsert(
    objectType: string | number,
    keyFields: string[],
    data: FireberryRecord,
    options?: UpsertOptions,
  ): Promise<UpsertResult> {
    const objectTypeStr = String(objectType);

    // Build key values from data
    const upsertKeyValues: Record<string, unknown> = {};
    for (const key of keyFields) {
      if (!(key in data)) {
        throw new Error(`Missing value for upsert key field: ${key}`);
      }
      upsertKeyValues[key] = data[key];
    }

    // Match with a filter rather than a query string, so key values need no escaping
    const conditions = keyFields.map((key) => {
      const value = data[key];
      if (value === null || value === undefined || value === '') {
        throw new FireberryError(`Upsert key field "${key}" has no value`, {
          code: FireberryErrorCode.INVALID_REQUEST,
        });
      }
      return {
        fieldName: key,
        operator: 'eq' as const,
        value: typeof value === 'number' || typeof value === 'boolean' ? value : String(value),
      };
    });

    // Query for existing record
    const queryResult = await this.client.query({
      objectType: objectTypeStr,
      fields: '*',
      filter: [{ type: 'AND', conditions }],
      limit: 1,
      showRealValue: true,
      signal: options?.signal,
    });

    const existingRecords = queryResult.records as FireberryRecord[];

    if (existingRecords.length > 0) {
      // Record exists - UPDATE
      const existingRecord = existingRecords[0];
      const idFieldName = getObjectIdFieldName(objectTypeStr);

      // Try to get the ID field value with exact casing first
      let recordId = existingRecord[idFieldName];

      // If not found, try case-insensitive lookup (for SDK compatibility)
      if (recordId === undefined || recordId === null) {
        const actualIdField = Object.keys(existingRecord).find(
          (key) => key.toLowerCase() === idFieldName.toLowerCase(),
        );

        if (actualIdField) {
          recordId = existingRecord[actualIdField];
        }
      }

      // If still not found, throw descriptive error
      if (recordId === undefined || recordId === null) {
        throw new Error(
          `Could not find ID field "${idFieldName}" in existing record. ` +
            `Available fields: ${Object.keys(existingRecord).join(', ')}`,
        );
      }

      const updatedRecord = await this.update(objectTypeStr, String(recordId), data, options);

      return {
        success: true,
        operationType: 'update',
        upsertKeys: keyFields,
        upsertKeyValues,
        oldRecord: existingRecord,
        newRecord: updatedRecord,
      };
    } else {
      // Record doesn't exist - CREATE
      const createdRecord = await this.create(objectTypeStr, data, options);

      return {
        success: true,
        operationType: 'create',
        upsertKeys: keyFields,
        upsertKeyValues,
        oldRecord: null,
        newRecord: createdRecord,
      };
    }
  }
}
