import type { RequestHandler } from 'express';
import type { z, ZodType } from 'zod';
import { AppError, type ErrorDetail } from '../utils/app-error.js';

interface Schemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

export function zodIssuesToDetails(error: z.ZodError, prefix?: string): ErrorDetail[] {
  return error.issues.map((issue) => ({
    path: [prefix, ...issue.path.map(String)].filter(Boolean).join('.'),
    message: issue.message,
  }));
}

/**
 * Validates and REPLACES req.body / req.query / req.params with the parsed values,
 * so unknown keys are stripped and handlers only ever see validated data.
 */
export function validate(schemas: Schemas): RequestHandler {
  return (req, _res, next) => {
    const details: ErrorDetail[] = [];
    for (const key of ['params', 'query', 'body'] as const) {
      const schema = schemas[key];
      if (!schema) continue;
      const result = schema.safeParse(req[key] ?? {});
      if (!result.success) {
        details.push(...zodIssuesToDetails(result.error, key));
        continue;
      }
      // Express 5 exposes req.query as a getter, so redefine it instead of assigning.
      Object.defineProperty(req, key, { value: result.data, writable: true, configurable: true, enumerable: true });
    }
    if (details.length) return next(AppError.validation(details));
    next();
  };
}
