import { Response } from 'express';
import { z } from 'zod';
import {
  AnnouncementCategory, CommunityCategory, DocumentCategory, MaintenancePriority,
  NotificationType, PaymentStatus, Prisma, PrismaClient, VisitorStatus,
} from './generated/prisma/client';
import { dateOnly, dateTime, text, uuid } from './http';
import {
  activeMaintenance, announcementRead, condoTimeZone, liveVisitors, outstandingPayments, reservationSchedule,
  sqlApartment, sqlZone, uncollectedDeliveries, upcomingReservation,
} from './read-data';

export const view = z.enum(['model', 'ios']).default('model');
const maxOffset = 100_000;
export const page = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(maxOffset).default(0),
  apartmentId: uuid.optional(),
  view,
}).strict();
const unread = z.enum(['true', 'false']).transform((value) => value === 'true').optional();
const newest = z.literal('newest').optional();
const params = {
  visitors: { segment: z.enum(['upcoming', 'active', 'history']).optional() },
  reservations: { segment: z.enum(['upcoming', 'history']).optional() },
  maintenance: { segment: z.enum(['active', 'history']).optional(), priority: z.nativeEnum(MaintenancePriority).optional() },
  deliveries: {
    segment: z.enum(['pending', 'history']).optional(), receivedOn: dateOnly.optional(), receivedSince: dateTime.optional(),
  },
  payments: { segment: z.enum(['outstanding', 'history']).optional() },
  announcements: { category: z.nativeEnum(AnnouncementCategory).optional(), unread, order: newest },
  documents: { category: z.nativeEnum(DocumentCategory).optional(), q: text.optional(), order: newest },
  notifications: { unread, type: z.nativeEnum(NotificationType).optional(), order: newest },
  'community-posts': { category: z.nativeEnum(CommunityCategory).optional(), order: newest },
} satisfies Record<string, z.ZodRawShape>;

type ListFields = {
  segment?: 'upcoming' | 'active' | 'history' | 'pending' | 'outstanding';
  priority?: MaintenancePriority;
  receivedOn?: Date;
  receivedSince?: Date;
  category?: AnnouncementCategory | DocumentCategory | CommunityCategory;
  unread?: boolean;
  q?: string;
  order?: 'newest';
  type?: NotificationType;
};
type ListQuery = z.infer<typeof page> & ListFields;
export type OrderBy = Record<string, 'asc' | 'desc'>[];
type Row = Record<string, unknown> & { id: string };

export function parseList(path: string, raw: unknown): ListQuery {
  return page.extend(params[path as keyof typeof params] ?? {}).parse(raw);
}

export function pagedRows<T>(res: Response, rows: T[], { limit, offset }: Pick<ListQuery, 'limit' | 'offset'>) {
  const more = rows.length > limit;
  res.set('X-Has-More', String(more));
  if (more && offset + limit <= maxOffset) res.set('X-Next-Offset', String(offset + limit));
  return rows.slice(0, limit);
}

export function matchesText(value: string) {
  return { contains: value.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
}

const orderBy = (field: string, direction: 'asc' | 'desc'): OrderBy => [{ [field]: direction }, { id: 'asc' }];

function visitorFilter(segment: ListFields['segment'], asOf: Date) {
  if (segment === 'upcoming') return { status: { in: liveVisitors }, expirationDate: { gte: asOf }, NOT: {
    status: VisitorStatus.active, arrivalDate: { lte: asOf },
  } };
  if (segment === 'active') return { status: VisitorStatus.active, arrivalDate: { lte: asOf }, expirationDate: { gte: asOf } };
  return { OR: [
    { status: { in: [VisitorStatus.cancelled, VisitorStatus.completed] } }, { expirationDate: { lt: asOf } },
  ] };
}

export function listFilters(path: string, query: ListQuery, userId: string, asOf: Date) {
  const { segment, priority, receivedSince, category, q, unread, order, type } = query;
  if (path === 'visitors' && segment) return {
    where: visitorFilter(segment, asOf), orderBy: orderBy('arrivalDate', segment === 'history' ? 'desc' : 'asc'),
  };
  if (path === 'maintenance' && (segment || priority)) return {
    where: { priority, status: segment === 'active' ? { in: activeMaintenance } : segment === 'history' ? { notIn: activeMaintenance } : undefined },
    orderBy: orderBy('createdAt', 'desc'),
  };
  if (path === 'deliveries' && (segment || receivedSince)) return {
    where: { status: segment === 'pending' ? uncollectedDeliveries : undefined, receivedAt: receivedSince && { gte: receivedSince } },
    orderBy: orderBy('receivedAt', 'desc'),
  };
  if (path === 'payments' && segment === 'outstanding') return {
    where: { status: { in: outstandingPayments } }, orderBy: orderBy('dueDate', 'asc'),
  };
  if (path === 'announcements' && (category || unread !== undefined || order)) return {
    where: { category, ...(unread === undefined ? {} : announcementRead(userId, unread)) }, orderBy: orderBy('createdAt', 'desc'),
  };
  if (path === 'documents' && (category || q || order)) return {
    where: { category, ...(q ? { OR: [
      { title: matchesText(q) }, ...Object.values(DocumentCategory)
        .filter((item) => item.replaceAll('_', ' ').includes(q.toLowerCase()) || item.includes(q.toLowerCase()))
        .map((item) => ({ category: item })),
    ] } : {}) }, orderBy: orderBy('date', 'desc'),
  };
  if (path === 'notifications' && (type || unread !== undefined || order)) return {
    where: { type, isRead: unread === undefined ? undefined : !unread }, orderBy: orderBy('date', 'desc'),
  };
  if (path === 'community-posts' && (category || order)) return {
    where: { category }, orderBy: orderBy('createdAt', 'desc'),
  };
  return { where: {}, orderBy: [{ id: 'asc' }] satisfies OrderBy };
}

export async function specializedPage(db: PrismaClient, path: string, query: ListQuery, apartmentId: unknown, asOf: Date) {
  const { segment, receivedOn, receivedSince, limit, offset } = query;
  const pagination = Prisma.sql`LIMIT ${limit + 1} OFFSET ${offset}`;
  if (path === 'payments' && segment === 'history') return db.$queryRaw<Row[]>`
    SELECT * FROM "Payment" WHERE ${sqlApartment(apartmentId)} AND status IN (${PaymentStatus.paid}::"PaymentStatus", ${PaymentStatus.cancelled}::"PaymentStatus")
    ORDER BY coalesce("paidDate", "dueDate") DESC, id ${pagination}
  `;
  if (path === 'deliveries' && (segment === 'history' || receivedOn)) {
    const status = segment === 'history' ? Prisma.sql`AND status = 'picked_up'` :
      segment === 'pending' ? Prisma.sql`AND status <> 'picked_up'` : Prisma.empty;
    const since = receivedSince ? Prisma.sql`AND "receivedAt" >= ${receivedSince.toISOString()}::timestamptz` : Prisma.empty;
    const on = receivedOn ? Prisma.sql`AND timezone(${sqlZone(await condoTimeZone(db))}, "receivedAt")::date = ${receivedOn.toISOString().slice(0, 10)}::date` : Prisma.empty;
    const order = segment === 'history' ? Prisma.sql`coalesce("pickupAt", "receivedAt")` : Prisma.sql`"receivedAt"`;
    return db.$queryRaw<Row[]>`
      SELECT * FROM "Delivery" WHERE ${sqlApartment(apartmentId)} ${status} ${since} ${on}
      ORDER BY ${order} DESC, id ${pagination}
    `;
  }
  if (path === 'reservations' && segment) {
    const timeZone = await condoTimeZone(db);
    const upcoming = upcomingReservation(asOf);
    const where = segment === 'upcoming' ? upcoming : Prisma.sql`NOT (${upcoming})`;
    const order = segment === 'upcoming' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    return db.$queryRaw<Row[]>`
      ${reservationSchedule(apartmentId, timeZone)}
      SELECT "Reservation".* FROM (SELECT id, "startsAt" FROM schedule WHERE ${where}) AS selected
      JOIN "Reservation" USING (id)
      ORDER BY "startsAt" ${order}, id ${pagination}
    `;
  }
}
