import type { ErrorRequestHandler, RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { Prisma } from '../generated/prisma/client.js';
import { AppError } from '../utils/app-error.js';
import { buildErrorBody } from '../utils/api-response.js';
import { zodIssuesToDetails } from './validate.js';
import { requestIdOf } from '../utils/request.js';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(AppError.notFound(`Route not found: ${req.method} ${req.path}`));
};

/** Maps any error to the standard error body. Internal details are logged, never returned. */
export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  const requestId = requestIdOf(req);
  let appError: AppError;

  if (err instanceof AppError) {
    appError = err;
  } else if (err instanceof z.ZodError) {
    appError = AppError.validation(zodIssuesToDetails(err));
  } else if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    appError = AppError.conflict();
  } else if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
    appError = AppError.notFound();
  } else if (err instanceof multer.MulterError) {
    appError =
      err.code === 'LIMIT_FILE_SIZE'
        ? new AppError(413, 'PAYLOAD_TOO_LARGE', 'File is too large')
        : AppError.badRequest(err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT' ? 'Too many files or unexpected file field' : 'Invalid upload');
  } else if (isBodyParserError(err)) {
    appError =
      err.type === 'entity.too.large'
        ? new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large')
        : AppError.badRequest('Malformed request body');
  } else {
    req.log?.error({ err }, 'unhandled error');
    res.status(500).json(buildErrorBody('INTERNAL_ERROR', 'An unexpected error occurred', requestId));
    return;
  }

  if (appError.statusCode >= 500) req.log?.error({ err }, appError.message);
  res.status(appError.statusCode).json(buildErrorBody(appError.code, appError.message, requestId, appError.details));
};

function isBodyParserError(err: unknown): err is { type: string; status: number } {
  return typeof err === 'object' && err !== null && 'type' in err && typeof err.type === 'string' && 'status' in err;
}
