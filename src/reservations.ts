import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { principal, Principal } from './auth';
import { Prisma, PrismaClient, Reservation, ReservationArea, ReservationStatus, Role } from './generated/prisma/client';
import { clock, dateOnly, HttpError, page, text, uuid, view } from './http';
import { normalizeNamedTimeZone } from './time-zone';

function facility(id: ReservationArea, label: string, opensAt: string, closesAt: string, capacity: number, feeMinor: number) {
  return {
    id, label, openingWindows: [{ opensAt, closesAt }], capacity, feeMinor, currency: 'BRL',
    slotMinutes: 30, bookable: true, defaultPartySize: 1,
  };
}

const facilities = {
  party_room: facility('party_room', 'Party Room', '09:00', '23:00', 50, 15000),
  bbq_area: facility('bbq_area', 'BBQ Area', '10:00', '22:00', 30, 10000),
  pool: facility('pool', 'Swimming Pool', '06:00', '22:00', 20, 0),
  gym: facility('gym', 'Gym', '05:00', '23:00', 15, 0),
  meeting_room: facility('meeting_room', 'Meeting Room', '08:00', '20:00', 10, 5000),
  sports_court: facility('sports_court', 'Sports Court', '07:00', '22:00', 20, 8000),
  coworking: facility('coworking', 'Coworking', '08:00', '20:00', 25, 0),
} satisfies Record<ReservationArea, ReturnType<typeof facility>>;

const booking = z.object({
  area: z.enum(ReservationArea), date: dateOnly.refine((date) => date.getUTCFullYear() >= 1), startTime: clock, endTime: clock,
  numberOfPeople: z.number().int().min(1).optional(), notes: text.nullable().optional(),
});
const managerFields = z.object({ apartmentId: uuid, residentName: text.optional() });
const createBooking = booking.extend(managerFields.shape).strict();
const updateBooking = createBooking.partial().extend({ status: z.enum(ReservationStatus).optional() }).strict();
const residentCancellation = z.object({ status: z.literal(ReservationStatus.cancelled) }).strict();
const availability = booking.pick({ area: true, date: true }).extend({ version: z.literal('2').optional() }).strict();
const reservationPage = page.extend({ segment: z.enum(['upcoming', 'history']).optional() });
const blocking = [ReservationStatus.pending, ReservationStatus.confirmed];
const active = (status: ReservationStatus) => status === ReservationStatus.pending || status === ReservationStatus.confirmed;
const overlap = z.object({
  driverAdapterError: z.object({ cause: z.object({
    kind: z.literal('postgres'), originalCode: z.literal('23P01'),
  }) }),
});

type Db = Prisma.TransactionClient;
type Times = { startsAt: Date; endsAt: Date };
type Schedule = Pick<Reservation, 'area' | 'date' | 'startTime' | 'endTime' | 'numberOfPeople'>;
type Context = { timeZone: string; asOf: Date };

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  if (result.error.issues.some((issue) => issue.path[0] === 'area')) {
    throw new HttpError(400, 'Unknown reservation area', 'RESERVATION_INVALID_AREA');
  }
  throw new HttpError(400, 'Invalid reservation request', 'RESERVATION_INVALID_REQUEST');
}

function notFound() {
  return new HttpError(404, 'Reservation not found', 'RESERVATION_NOT_FOUND');
}

function forbidden() {
  return new HttpError(403, 'Reservation action not allowed for this account', 'RESERVATION_FORBIDDEN');
}

async function getContext(db: Db, now: () => Date): Promise<Context> {
  const settings = await db.condoSettings.findUnique({ where: { id: 1 }, select: { timeZone: true } });
  if (!settings) throw new HttpError(409, 'Condo time zone is not configured', 'RESERVATION_TIME_ZONE_REQUIRED');
  return { timeZone: normalizeNamedTimeZone(settings.timeZone), asOf: now() };
}

function scope(user: Principal, apartmentId?: string) {
  const unit = user.role === Role.resident ? user.apartmentId : apartmentId;
  if (user.role === Role.resident && (!unit || (apartmentId && unit !== apartmentId))) return Prisma.sql`FALSE`;
  return unit ? Prisma.sql`"apartmentId" = ${unit}::uuid` : Prisma.sql`TRUE`;
}

function zoneParameter(timeZone: string) {
  if (!/^[+-]/.test(timeZone)) return Prisma.sql`${timeZone}::text`;
  const offset = new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;
  return Prisma.sql`${offset}::interval`;
}

function zoned(date: Prisma.Sql, time: Prisma.Sql, timeZone: string) {
  return Prisma.sql`timezone(${zoneParameter(timeZone)}, ${date}::date + ${time}::time)`;
}

const localDate = (date: Date) => date.toISOString().slice(0, 10);

async function getTimes(db: Db, schedule: Schedule, timeZone: string) {
  const day = Prisma.sql`${localDate(schedule.date)}`;
  const start = Prisma.sql`${schedule.startTime}`;
  const end = Prisma.sql`${schedule.endTime}`;
  const zone = zoneParameter(timeZone);
  const [times] = await db.$queryRaw<(Times & { valid: boolean })[]>`
    SELECT "startsAt", "endsAt",
      timezone(${zone}, "startsAt") = ${day}::date + ${start}::time
      AND timezone(${zone}, "endsAt") = ${day}::date + ${end}::time AS valid
    FROM (SELECT ${zoned(day, start, timeZone)} AS "startsAt", ${zoned(day, end, timeZone)} AS "endsAt") AS times
  `;
  return times;
}

async function validate(db: Db, schedule: Schedule, { timeZone, asOf }: Context) {
  const policy = facilities[schedule.area];
  if (!policy.bookable) throw new HttpError(400, 'Reservation area is not bookable', 'RESERVATION_AREA_UNBOOKABLE');
  if (schedule.endTime <= schedule.startTime) {
    throw new HttpError(400, 'End time must follow start time', 'RESERVATION_INVALID_INTERVAL');
  }
  if (!policy.openingWindows.some(({ opensAt, closesAt }) => schedule.startTime >= opensAt && schedule.endTime <= closesAt)) {
    throw new HttpError(400, 'Reservation is outside opening hours', 'RESERVATION_OUTSIDE_HOURS');
  }
  if (schedule.numberOfPeople > policy.capacity) {
    throw new HttpError(400, 'Party size exceeds area capacity', 'RESERVATION_CAPACITY_EXCEEDED');
  }
  const times = await getTimes(db, schedule, timeZone);
  if (!times.valid || times.endsAt <= times.startsAt) {
    throw new HttpError(400, 'Invalid local reservation time', 'RESERVATION_INVALID_LOCAL_TIME');
  }
  if (times.startsAt < asOf) {
    throw new HttpError(400, 'Reservation starts in the past', 'RESERVATION_START_IN_PAST');
  }
  return times;
}

const actionStatus = {
  cancel: ReservationStatus.cancelled, confirm: ReservationStatus.confirmed, complete: ReservationStatus.completed,
} as const;
type Action = keyof typeof actionStatus;

function allowedActions(status: ReservationStatus, times: Times, now: Date, user: Principal) {
  const actions: Action[] = [];
  if (active(status) && times.endsAt > now) actions.push('cancel');
  if (user.role !== Role.resident) {
    if (status === ReservationStatus.pending && times.startsAt >= now) actions.push('confirm');
    if (status === ReservationStatus.confirmed) actions.push('complete');
  }
  return actions;
}

function serialize(row: Reservation & Times, { timeZone, asOf }: Context, user: Principal, requestedView: z.infer<typeof view> = 'model') {
  const date = localDate(row.date);
  const fee = Number(row.fee);
  const model = {
    ...row, date, fee, feeMinor: Math.round(fee * 100), currency: facilities[row.area].currency, timeZone,
    allowedActions: allowedActions(row.status, row, asOf, user),
  };
  if (requestedView === 'ios') {
    return {
      ...model, facilityName: facilities[row.area].label,
      reservationDate: date + 'T' + row.startTime + ':00', endTime: date + 'T' + row.endTime + ':00',
    };
  }
  return model;
}

function selectBookings(where: Prisma.Sql, { timeZone }: Context) {
  return Prisma.sql`
    SELECT "Reservation".*,
      ${zoned(Prisma.sql`"date"`, Prisma.sql`"startTime"`, timeZone)} AS "startsAt",
      ${zoned(Prisma.sql`"date"`, Prisma.sql`"endTime"`, timeZone)} AS "endsAt"
    FROM "Reservation" WHERE ${where}
  `;
}

async function write<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && overlap.safeParse(error.meta).success) {
      throw new HttpError(409, 'Reservation overlaps a booked slot', 'RESERVATION_OVERLAP');
    }
    throw error;
  }
}

export function reservationRoutes(db: PrismaClient, now: () => Date) {
  const router = Router();
  const collection = '/reservations';
  const item = collection + '/:id';

  router.get('/reservation-areas', (_req, res) => {
    res.json(Object.values(facilities));
  });

  router.get(collection + '/availability', async (req, res) => {
    const { area, date, version } = parse(availability, req.query);
    const context = version ? await getContext(db, now) : undefined;
    const bookedSlots = await db.reservation.findMany({
      where: { area, date, status: { in: blocking } },
      select: { startTime: true, endTime: true }, distinct: ['startTime', 'endTime'],
      orderBy: [{ startTime: 'asc' }, { endTime: 'asc' }],
    });
    res.json(context ? {
      area, date: localDate(date), ...context, openingWindows: facilities[area].openingWindows, bookedSlots,
    } : bookedSlots);
  });

  router.get(collection, async (req, res) => {
    const user = principal(req);
    const { apartmentId, limit, offset, segment, view } = parse(reservationPage, req.query);
    const context = await getContext(db, now);
    const upcoming = Prisma.sql`"status" IN ('pending', 'confirmed') AND "endsAt" > ${context.asOf}::timestamptz`;
    const where = segment === 'upcoming' ? upcoming : segment === 'history' ? Prisma.sql`NOT (${upcoming})` : Prisma.sql`TRUE`;
    const order = segment === 'upcoming' ? Prisma.sql`"startsAt" ASC,` : segment === 'history' ? Prisma.sql`"startsAt" DESC,` : Prisma.empty;
    const rows = await db.$queryRaw<(Reservation & Times)[]>`
      SELECT * FROM (${selectBookings(scope(user, apartmentId), context)}) AS bookings
      WHERE ${where} ORDER BY ${order} id ASC LIMIT ${limit} OFFSET ${offset}
    `;
    res.json(rows.map((row) => serialize(row, context, user, view)));
  });

  router.get(item, async (req, res) => {
    const user = principal(req);
    const id = parse(uuid, req.params.id);
    const query = parse(z.object({ view }).strict(), req.query);
    const context = await getContext(db, now);
    const [row] = await db.$queryRaw<(Reservation & Times)[]>(
      selectBookings(Prisma.sql`id = ${id}::uuid AND ${scope(user)}`, context),
    );
    if (!row) throw notFound();
    res.json(serialize(row, context, user, query.view));
  });

  router.post(collection, async (req, res) => {
    const user = principal(req);
    if (user.role === Role.resident && !user.apartmentId) throw forbidden();
    const body = parse(z.looseObject({}), req.body);
    delete body.fee;
    delete body.reservationCode;
    delete body.status;
    const data = user.role === Role.resident
      ? { ...parse(booking.strict(), body), apartmentId: user.apartmentId!, residentName: user.name }
      : parse(createBooking, body);
    const policy = facilities[data.area];
    const schedule = { ...data, numberOfPeople: data.numberOfPeople ?? policy.defaultPartySize };
    const context = await getContext(db, now);
    const { startsAt, endsAt } = await validate(db, schedule, context);
    const row = await write(() => db.reservation.create({
      data: {
        ...schedule, status: ReservationStatus.pending, fee: policy.feeMinor / 100,
        reservationCode: randomUUID(), residentName: data.residentName ?? user.name,
      },
    }));
    res.location('/api/v1' + collection + '/' + row.id).status(201)
      .json(serialize({ ...row, startsAt, endsAt }, context, user));
  });

  router.patch(item, async (req, res) => {
    const user = principal(req);
    const id = parse(uuid, req.params.id);
    if (user.role === Role.resident && (!user.apartmentId || !residentCancellation.safeParse(req.body).success)) throw forbidden();
    const data = parse(updateBooking, req.body);
    if (!Object.keys(data).length) throw new HttpError(400, 'At least one field is required', 'RESERVATION_INVALID_REQUEST');
    const response = await write(() => db.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Reservation" WHERE id = ${id}::uuid AND ${scope(user)} FOR UPDATE
      `;
      if (!locked) throw notFound();
      const existing = await tx.reservation.findUniqueOrThrow({ where: { id } });
      const context = await getContext(tx, now);
      const previous = await getTimes(tx, existing, context.timeZone);
      if (data.status && !allowedActions(existing.status, previous, context.asOf, user)
        .some((action) => actionStatus[action] === data.status)) {
        throw new HttpError(409, 'Reservation status transition is not allowed', 'RESERVATION_INVALID_TRANSITION');
      }
      const scheduleChanged = data.area !== undefined || data.date !== undefined || data.startTime !== undefined ||
        data.endTime !== undefined || data.numberOfPeople !== undefined;
      const { startsAt, endsAt } = scheduleChanged || data.status === ReservationStatus.confirmed
        ? await validate(tx, { ...existing, ...data }, context) : previous;
      const fee = data.area !== undefined && data.area !== existing.area ? facilities[data.area].feeMinor / 100 : undefined;
      const row = await tx.reservation.update({ where: { id }, data: { ...data, fee } });
      return serialize({ ...row, startsAt, endsAt }, context, user);
    }));
    res.json(response);
  });

  router.delete(item, async (req, res) => {
    const user = principal(req);
    if (user.role === Role.resident) throw forbidden();
    await db.reservation.delete({ where: { id: parse(uuid, req.params.id) } });
    res.sendStatus(204);
  });
  return router;
}
