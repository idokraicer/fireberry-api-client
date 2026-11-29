/**
 * Query v3 through @fireberry/sdk, which exposes it as `api.v3.query` from 0.3.0
 */
import { FireberryError, FireberryErrorCode } from '../errors';
import type { QueryV3Body } from '../types/query';
import type { FireberrySDKAPI, SDKResponseData } from '../types/sdk';
import { readQueryV3Page, type QueryPage } from './v3';

/** `page` is undefined when the SDK reports a failure; the response then carries the error */
export async function queryV3ViaSDK(
  api: FireberrySDKAPI,
  body: QueryV3Body,
): Promise<{ response: SDKResponseData; page?: QueryPage }> {
  if (!api.v3?.query) {
    throw new FireberryError(
      'Queries need @fireberry/sdk 0.3.0 or newer (sdk.api.v3.query). Upgrade the SDK.',
      { code: FireberryErrorCode.INVALID_REQUEST },
    );
  }

  const response = await api.v3.query(body);
  return response.success ? { response, page: readQueryV3Page(response.data) } : { response };
}
