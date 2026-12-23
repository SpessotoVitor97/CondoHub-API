import { Response } from 'express';
import { z } from 'zod';

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

export const uuid = z.string().uuid().toLowerCase();
export const view = z.enum(['model', 'ios']).default('model');
const maxPageOffset = 100_000;
export const page = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(maxPageOffset).default(0),
  apartmentId: uuid.optional(),
  view,
}).strict();
export function pagedRows<T>(res: Response, rows: T[], { limit, offset }: Pick<z.infer<typeof page>, 'limit' | 'offset'>) {
  const more = rows.length > limit;
  res.set('X-Has-More', String(more));
  if (more && offset + limit <= maxPageOffset) res.set('X-Next-Offset', String(offset + limit));
  return rows.slice(0, limit);
}

export const text = z.string().trim().min(1).max(250);
export const longText = z.string().trim().min(1).max(4000);
export const email = z.string().trim().email().max(254).toLowerCase();
export const password = z.string().min(12).refine((value) => Buffer.byteLength(value) <= 72, 'Password exceeds 72 bytes');
export const money = z.number().nonnegative().max(9_999_999_999.99).multipleOf(0.01);
const isoDate = z.string().date();
const timestamp = z.string().datetime({ offset: true });
export const dateTime = z.union([timestamp, isoDate]).transform((value) => new Date(value));
export const dateOnly = isoDate.transform((value) => new Date(value));
export const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const strings = z.array(text).max(30);
export const link = z.string().max(2048).url().refine((value) => /^https?:\/\//i.test(value), 'Expected an HTTP(S) URL');
