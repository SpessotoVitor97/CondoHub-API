import {
  AnnouncementCategory, DeliveryStatus, MaintenanceStatus, PaymentStatus, Prisma, ReservationArea, Role, VisitorStatus,
} from './generated/prisma/client';
import { Principal } from './auth';
import { HttpError } from './http';

export const outstandingPayments = [PaymentStatus.pending, PaymentStatus.overdue];
export const activeMaintenance = [
  MaintenanceStatus.reported, MaintenanceStatus.under_review, MaintenanceStatus.scheduled, MaintenanceStatus.in_progress,
];
export const liveVisitors = [VisitorStatus.pending, VisitorStatus.active];
export const uncollectedDeliveries = { not: DeliveryStatus.picked_up };

export const facilityLabels: Record<ReservationArea, string> = {
  pool: 'Swimming Pool', party_room: 'Party Room', gym: 'Gym', sports_court: 'Sports Court',
  bbq_area: 'BBQ Area', meeting_room: 'Meeting Room', coworking: 'Coworking',
};

export const announcementRead = (userId: string, unread: boolean) =>
  unread ? { reads: { none: { userId } } } : { reads: { some: { userId } } };

export async function summaryApartment(db: Prisma.TransactionClient, user: Principal, requestedId?: string) {
  if (user.role === Role.resident) {
    if (!user.apartmentId || (requestedId && requestedId !== user.apartmentId)) {
      throw new HttpError(403, 'Only your apartment is available');
    }
    return user.apartmentId;
  }
  if (!requestedId) throw new HttpError(400, 'Select an apartment with apartmentId');
  await db.apartment.findUniqueOrThrow({ where: { id: requestedId }, select: { id: true } });
  return requestedId;
}

export async function paymentTotals(db: Prisma.TransactionClient, apartmentId: string) {
  const groups = await db.payment.groupBy({
    by: ['status'], where: { apartmentId, status: { in: outstandingPayments } },
    _count: { _all: true }, _sum: { amount: true },
  });
  const counts = Object.fromEntries(groups.map((group) => [group.status, group._count._all]));
  const balance = groups.reduce((total, group) => total.plus(group._sum.amount ?? 0), new Prisma.Decimal(0));
  return {
    currency: 'BRL', outstandingTotalMinor: balance.times(100).toNumber(),
    pendingCount: counts.pending ?? 0, overdueCount: counts.overdue ?? 0,
  };
}

export const unreadNotifications = (db: Prisma.TransactionClient, apartmentId: string) =>
  db.appNotification.count({ where: { apartmentId, isRead: false } });

export async function condoTimeZone(db: Prisma.TransactionClient) {
  const settings = await db.condoSettings.findUnique({ where: { id: 1 }, select: { timeZone: true } });
  const timeZone = settings?.timeZone ?? 'America/Sao_Paulo';
  return new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;
}

export function sqlZone(timeZone: string) {
  return /^[+-]/.test(timeZone) ? Prisma.sql`${timeZone}::interval` : Prisma.sql`${timeZone}::text`;
}

export function sqlApartment(apartmentId: unknown) {
  if (typeof apartmentId === 'string') return Prisma.sql`"apartmentId" = ${apartmentId}::uuid`;
  return apartmentId === undefined ? Prisma.sql`TRUE` : Prisma.sql`FALSE`;
}

export function reservationSchedule(apartmentId: unknown, timeZone: string) {
  const zone = sqlZone(timeZone);
  return Prisma.sql`
    WITH schedule AS (
      SELECT id, area, status,
        timezone(${zone}, date + "startTime"::time) AS "startsAt",
        timezone(${zone}, date + "endTime"::time) AS "endsAt"
      FROM "Reservation" WHERE ${sqlApartment(apartmentId)}
    )
  `;
}

export const upcomingReservation = (asOf: Date) =>
  Prisma.sql`status IN ('pending', 'confirmed') AND "endsAt" > ${asOf.toISOString()}::timestamptz`;

export async function homeSummary(db: Prisma.TransactionClient, apartmentId: string, userId: string, asOf: Date) {
  const timeZone = await condoTimeZone(db);
  const maintenance = { apartmentId, status: { in: activeMaintenance } };
  const unread = announcementRead(userId, true);
  const announcementFields = { id: true, title: true, body: true, category: true, createdAt: true, attachments: true } as const;
  const announcementOrder = [{ createdAt: 'desc' }, { id: 'asc' }] satisfies Prisma.AnnouncementOrderByWithRelationInput[];
  const [
    payments, unreadNotificationCount, unreadAnnouncementCount, activeMaintenanceCount,
    visitors, reservations, scheduled, pendingDeliveries, important, recentUnread,
  ] = await Promise.all([
    paymentTotals(db, apartmentId),
    unreadNotifications(db, apartmentId),
    db.announcement.count({ where: unread }),
    db.maintenanceRequest.count({ where: maintenance }),
    db.visitor.findMany({
      where: { apartmentId, status: { in: liveVisitors }, arrivalDate: { gte: asOf } },
      orderBy: [{ arrivalDate: 'asc' }, { id: 'asc' }], take: 2, select: { id: true, name: true, arrivalDate: true },
    }),
    db.$queryRaw<{ id: string; area: ReservationArea; startsAt: Date }[]>`
      ${reservationSchedule(apartmentId, timeZone)}
      SELECT id, area, "startsAt" FROM schedule WHERE ${upcomingReservation(asOf)}
      ORDER BY "startsAt", id LIMIT 2
    `,
    db.maintenanceRequest.findFirst({
      where: { ...maintenance, scheduledAt: { gte: asOf } },
      orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }], select: { id: true, title: true, scheduledAt: true },
    }),
    db.delivery.findMany({
      where: { apartmentId, status: uncollectedDeliveries },
      orderBy: [{ receivedAt: 'desc' }, { id: 'asc' }], take: 2,
    }),
    db.announcement.findFirst({
      where: { category: AnnouncementCategory.important }, orderBy: announcementOrder,
      select: { ...announcementFields, reads: { where: { userId }, select: { userId: true } } },
    }),
    db.announcement.findMany({ where: unread, orderBy: announcementOrder, take: 3, select: announcementFields }),
  ]);
  const upcomingItems = [
    ...visitors.map(({ id, name, arrivalDate }) => ({ id, kind: 'visitor', title: name, date: arrivalDate })),
    ...reservations.map(({ id, area, startsAt }) => ({ id, kind: 'reservation', area, title: facilityLabels[area], date: startsAt })),
    ...(scheduled?.scheduledAt ? [{ id: scheduled.id, kind: 'maintenance', title: scheduled.title, date: scheduled.scheduledAt }] : []),
  ].sort((a, b) => a.date.getTime() - b.date.getTime() || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  const { reads, ...importantAnnouncement } = important ?? {};
  return {
    apartmentId, asOf, timeZone, payments, unreadNotificationCount, unreadAnnouncementCount, activeMaintenanceCount,
    upcomingItems, pendingDeliveries,
    importantAnnouncement: reads ? { ...importantAnnouncement, isRead: reads.length > 0 } : null,
    recentUnreadAnnouncements: recentUnread.map((row) => ({ ...row, isRead: false })),
  };
}
