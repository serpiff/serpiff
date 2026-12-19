// An `ApiError` with a `code`, for tests: the constructor takes the `code` as its seventh argument,
// after the optional fields that only some errors have.

import { ApiError } from './client';

export function apiErrorWithCode(status: number, message: string, code: string, tokenSource?: string): ApiError {
  return new ApiError(status, message, undefined, undefined, undefined, undefined, code, undefined, undefined, undefined, tokenSource);
}
