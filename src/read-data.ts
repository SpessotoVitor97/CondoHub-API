import {
  AnnouncementCategory, DeliveryStatus, MaintenanceStatus, PaymentStatus, Prisma, ReservationArea, Role,
} from './generated/prisma/client';
import { Principal } from './auth';
import { HttpError } from './http';
import { facilities, selectBookings, upcomingReservation } from './reservations';
import { condoTimeZone } from './time-zone';
import { liveVisitorStatuses } from './write-policy';

export const outstandingPayments = [PaymentStatus.pending, PaymentStatus.overdue];
export const activeMaintenance = [
  MaintenanceStatus.reported, MaintenanceStatus.under_review, MaintenanceStatus.scheduled, MaintenanceStatus.in_progress,
];
export const uncollectedDeliveries = { not: DeliveryStatus.picked_up };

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
    by: ['status'], where: { apartmentId, status: { in: [...outstandingPayments, PaymentStatus.paid] } },
    _count: { _all: true }, _sum: { amount: true },
  });
  const counts = Object.fromEntries(groups.map((group) => [group.status, group._count._all]));
  const balance = groups.filter(({ status }) => status !== PaymentStatus.paid)
    .reduce((total, group) => total.plus(group._sum.amount ?? 0), new Prisma.Decimal(0));
  return {
    currency: 'BRL', outstandingTotalMinor: balance.times(100).toNumber(),
    pendingCount: counts.pending ?? 0, overdueCount: counts.overdue ?? 0, paidCount: counts.paid ?? 0,
  };
}

export const unreadNotifications = (db: Prisma.TransactionClient, apartmentId: string) =>
  db.appNotification.count({ where: { apartmentId, isRead: false } });

export function sqlApartment(apartmentId: unknown) {
  if (typeof apartmentId === 'string') return Prisma.sql`"apartmentId" = ${apartmentId}::uuid`;
  return apartmentId === undefined ? Prisma.sql`TRUE` : Prisma.sql`FALSE`;
}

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
      where: { apartmentId, status: { in: liveVisitorStatuses }, arrivalDate: { gte: asOf } },
      orderBy: [{ arrivalDate: 'asc' }, { id: 'asc' }], take: 2, select: { id: true, name: true, arrivalDate: true },
    }),
    db.$queryRaw<{ id: string; area: ReservationArea; startsAt: Date }[]>`
      SELECT id, area, "startsAt" FROM (${selectBookings(sqlApartment(apartmentId), timeZone)}) AS bookings
      WHERE ${upcomingReservation(asOf)}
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
    ...reservations.map(({ id, area, startsAt }) => ({ id, kind: 'reservation', area, title: facilities[area].label, date: startsAt })),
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
