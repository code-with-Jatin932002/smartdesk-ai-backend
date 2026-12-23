import type { Response } from 'express';
import type { ErrorCode, ErrorDetail } from './app-error.js';

export interface SuccessBody<T> {
  success: true;
  data: T;
  meta?: Record<string, unknown>;
}

export interface ErrorBody {
  success: false;
  error: {
    code: ErrorCode;
    message: string;
    details?: ErrorDetail[];
    requestId?: string;
  };
}

export function sendSuccess<T>(res: Response, data: T, statusCode = 200, meta?: Record<string, unknown>) {
  const body: SuccessBody<T> = meta ? { success: true, data, meta } : { success: true, data };
  return res.status(statusCode).json(body);
}

export function sendCreated<T>(res: Response, data: T) {
  return sendSuccess(res, data, 201);
}

export function sendMessage(res: Response, message: string, statusCode = 200) {
  return sendSuccess(res, { message }, statusCode);
}

export function buildErrorBody(
  code: ErrorCode,
  message: string,
  requestId?: string,
  details?: ErrorDetail[],
): ErrorBody {
  return {
    success: false,
    error: { code, message, ...(details?.length ? { details } : {}), ...(requestId ? { requestId } : {}) },
  };
}
