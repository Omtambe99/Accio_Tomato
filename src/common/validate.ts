import type { Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { ValidationError } from './errors.js';

type Schemas = { params?: z.ZodType; body?: z.ZodType };
type Output<S> = S extends z.ZodType ? z.output<S> : undefined;
type Input<S extends Schemas> = { params: Output<S['params']>; body: Output<S['body']> };

/** Validates params and body, then calls the handler with the parsed, typed values. */
export function validated<const S extends Schemas>(
  schemas: S,
  handler: (req: Request, res: Response, input: Input<S>) => Promise<void>,
): RequestHandler {
  return async (req, res) => {
    const details: unknown[] = [];
    const parsePart = (part: 'params' | 'body') => {
      const schema = schemas[part];
      if (!schema) return undefined;
      const result = schema.safeParse(req[part] ?? {});
      if (result.success) return result.data;
      for (const issue of result.error.issues) {
        details.push({ in: part, path: issue.path.join('.'), message: issue.message });
      }
      return undefined;
    };
    const input = { params: parsePart('params'), body: parsePart('body') };
    if (details.length > 0) throw new ValidationError(details);
    await handler(req, res, input as Input<S>);
  };
}

export const idParams = z.object({ id: z.guid() });
