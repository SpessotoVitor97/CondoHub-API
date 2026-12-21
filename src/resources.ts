import {
  AnnouncementCategory, CommunityCategory, DeliveryStatus, DocumentCategory, MaintenanceCategory,
  MaintenancePriority, MaintenanceStatus, NotificationType, PaymentMethod, PaymentStatus, Prisma,
  PrismaClient, ReservationArea, ReservationStatus, Role, VisitorStatus, VisitorType,
} from './generated/prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { principal, Principal } from './auth';
import { clock, dateOnly, dateTime, HttpError, link, longText, money, strings, text, uuid } from './http';
import { durationHours, issueVisitorPass, liveVisitorStatuses, updateDelivery, updateMaintenance, updatePayment, updateVisitor, visitorPass, wantsPickup } from './write-policy';

type Row = Record<string, unknown> & { id: string };
type Where = Record<string, unknown>;
type OrderBy = Record<string, 'asc' | 'desc'>;
type Delegate = {
  findMany(args: { where: Where; take: number; skip: number; orderBy: OrderBy | OrderBy[]; include?: Where }): Promise<Row[]>;
  findFirst(args: { where: Where; include?: Where }): Promise<Row | null>;
  create(args: { data: Where; include?: Where }): Promise<Row>;
  update(args: { where: Where; data: Where; include?: Where }): Promise<Row>;
  delete(args: { where: Where }): Promise<Row>;
};
type Operation = 'create' | 'update' | 'delete';
type Access = Partial<Record<Operation, readonly string[] | true>>;
type Resource = {
  model: string;
  schema: z.ZodObject;
  scope: 'unit' | 'apartment' | 'public';
  managers?: typeof Role.administrator;
  resident?: Access;
};
const unit = { apartmentId: uuid };
const nullableText = text.nullable().optional();
const optionalLink = link.nullable().optional();
const apartmentChildren = { householdMembers: true, pets: true, vehicles: true };

const resources = {
  apartments: {
    model: 'apartment', scope: 'apartment', managers: Role.administrator,
    schema: z.object({ number: text, building: text, floor: z.number().int().min(-20).max(300), parkingSpaces: strings.optional(), storageUnit: nullableText }),
  },
  'household-members': {
    model: 'householdMember', scope: 'unit', resident: { create: true, update: true, delete: true },
    schema: z.object({ ...unit, name: text, relationship: text }),
  },
  pets: {
    model: 'pet', scope: 'unit', resident: { create: true, update: true, delete: true },
    schema: z.object({ ...unit, name: text, species: text }),
  },
  vehicles: {
    model: 'vehicle', scope: 'unit', resident: { create: true, update: true, delete: true },
    schema: z.object({ ...unit, licensePlate: text, model: text, color: text, parkingSpace: nullableText }),
  },
  visitors: {
    model: 'visitor', scope: 'unit',
    resident: { create: ['name', 'phone', 'arrivalDate', 'expirationDate', 'vehicle', 'visitorType', 'notes'], update: ['name', 'phone', 'arrivalDate', 'expirationDate', 'vehicle', 'notes', 'status'], delete: true },
    schema: z.object({
      ...unit, name: text, phone: text, arrivalDate: dateTime, expirationDate: dateTime, vehicle: nullableText,
      status: z.nativeEnum(VisitorStatus).optional(), visitorType: z.nativeEnum(VisitorType), notes: nullableText,
    }),
  },
  deliveries: {
    model: 'delivery', scope: 'unit',
    schema: z.object({
      ...unit, company: text, trackingNumber: text, receivedAt: dateTime.optional(), pickupAt: dateTime.nullable().optional(),
      status: z.nativeEnum(DeliveryStatus).optional(), recipientName: text.optional(), recipientId: uuid.optional(),
      packageType: text.optional(), notes: nullableText,
    }),
  },
  payments: {
    model: 'payment', scope: 'unit',
    schema: z.object({
      ...unit, referenceMonth: text, amount: money, dueDate: dateTime, paidDate: dateTime.nullable().optional(),
      status: z.nativeEnum(PaymentStatus).optional(), paymentMethod: z.nativeEnum(PaymentMethod).nullable().optional(),
    }),
  },
  reservations: {
    model: 'reservation', scope: 'unit',
    resident: { create: ['area', 'date', 'startTime', 'endTime', 'numberOfPeople', 'notes'], update: ['status'] },
    schema: z.object({
      ...unit, area: z.nativeEnum(ReservationArea), date: dateOnly, startTime: clock, endTime: clock,
      status: z.nativeEnum(ReservationStatus).optional(), reservationCode: text, fee: money,
      numberOfPeople: z.number().int().min(1).max(1000), residentName: text, notes: nullableText,
    }),
  },
  maintenance: {
    model: 'maintenanceRequest', scope: 'unit',
    resident: { create: ['category', 'title', 'requestDescription', 'priority', 'photos'], update: ['title', 'requestDescription', 'photos', 'status'] },
    schema: z.object({
      ...unit, category: z.nativeEnum(MaintenanceCategory), title: text, requestDescription: longText,
      priority: z.nativeEnum(MaintenancePriority), createdAt: dateTime.optional(), scheduledAt: dateTime.nullable().optional(),
      completedAt: dateTime.nullable().optional(), status: z.nativeEnum(MaintenanceStatus).optional(),
      photos: strings.optional(), staffComment: nullableText,
    }),
  },
  announcements: {
    model: 'announcement', scope: 'public',
    schema: z.object({ title: text, body: longText, category: z.nativeEnum(AnnouncementCategory), createdAt: dateTime.optional(), attachments: strings.optional() }),
  },
  notifications: {
    model: 'appNotification', scope: 'unit', resident: { update: ['isRead'] },
    schema: z.object({ ...unit, title: text, body: longText, date: dateTime.optional(), type: z.nativeEnum(NotificationType), isRead: z.boolean().optional() }),
  },
  documents: {
    model: 'document', scope: 'public',
    schema: z.object({ title: text, category: z.nativeEnum(DocumentCategory), date: dateTime.optional(), fileType: text, fileSize: z.number().int().min(0).max(2_147_483_647), fileUrl: optionalLink }),
  },
  'community-posts': {
    model: 'communityPost', scope: 'unit', resident: { create: ['title', 'body', 'category', 'imageUrl'], update: ['isReported'] },
    schema: z.object({
      apartmentId: uuid.nullable().optional(), title: text, body: longText, category: z.nativeEnum(CommunityCategory),
      isReported: z.boolean().optional(), imageUrl: optionalLink,
    }),
  },
  messages: {
    model: 'message', scope: 'unit', resident: { create: ['text', 'imageUrl', 'documentUrl'] },
    schema: z.object({ ...unit, text: longText, timestamp: dateTime.optional(), imageUrl: optionalLink, documentUrl: optionalLink }),
  },
} satisfies Record<string, Resource>;

const resourceEntries: [string, Resource][] = Object.entries(resources);
const view = z.enum(['model', 'ios']).default('model');
const checkViolation = z.object({
  driverAdapterError: z.object({ cause: z.object({ kind: z.literal('postgres'), originalCode: z.literal('23514') }) }),
});
const page = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  apartmentId: uuid.optional(),
  view,
}).strict();
const apartmentSearch = page.extend({ q: text.optional() });
const availabilityQuery = z.object({ area: z.nativeEnum(ReservationArea), date: dateOnly }).strict();
const visitorPage = page.extend({ segment: z.enum(['upcoming', 'active', 'history']).optional() });
const guardedTables: Record<string, string | undefined> = {
  visitors: '"Visitor"', maintenance: '"MaintenanceRequest"', deliveries: '"Delivery"', payments: '"Payment"',
};

function filter(resource: Resource, user: Principal, apartmentId?: string): Where {
  if (resource.scope === 'public') {
    if (apartmentId) throw new HttpError(400, 'This resource is not apartment-scoped');
    return {};
  }
  const key = resource.scope === 'apartment' ? 'id' : 'apartmentId';
  if (user.role !== Role.resident) return apartmentId ? { [key]: apartmentId } : {};
  if (!user.apartmentId || (apartmentId && apartmentId !== user.apartmentId)) {
    return { [key]: { in: [] } };
  }
  return { [key]: user.apartmentId };
}

const reservationFees: Record<ReservationArea, number> = {
  party_room: 150, bbq_area: 100, pool: 0, gym: 0, meeting_room: 50, sports_court: 80, coworking: 0,
};

const facilityLabels: Record<ReservationArea, string> = {
  pool: 'Swimming Pool', party_room: 'Party Room', gym: 'Gym', sports_court: 'Sports Court',
  bbq_area: 'BBQ Area', meeting_room: 'Meeting Room', coworking: 'Coworking',
};

function serialize(path: string, row: Row, requestedView: z.infer<typeof view>, role: Role, now: Date) {
  const { reads, apartment, ...data } = row;
  if (path === 'announcements') return { ...data, isRead: Array.isArray(reads) && reads.length > 0 };
  if (path === 'visitors') return visitorPass(data, role, now);
  if (path === 'payments') {
    delete data.recordedById;
    return { ...data, amount: Number(data.amount) };
  }
  if (path === 'reservations') {
    const date = (data.date as Date).toISOString().slice(0, 10);
    const model = { ...data, date, fee: Number(data.fee) };
    if (requestedView === 'ios') {
      return {
        ...model,
        facilityName: facilityLabels[data.area as ReservationArea],
        reservationDate: date + 'T' + data.startTime + ':00',
        endTime: date + 'T' + data.endTime + ':00',
      };
    }
    return model;
  }
  if (requestedView === 'ios' && path === 'deliveries') {
    return {
      ...data,
      carrier: data.company,
      deliveryDate: data.status === DeliveryStatus.picked_up && data.pickupAt ? data.pickupAt : data.receivedAt,
      status: data.status === DeliveryStatus.picked_up ? 'delivered' : 'pending',
    };
  }
  if (requestedView === 'ios' && path === 'maintenance') {
    const legacyCategory = data.category === MaintenanceCategory.common_area ? 'carpentry' :
      data.category === MaintenanceCategory.security ? 'locksmith' : data.category;
    const status = data.status === MaintenanceStatus.completed || data.status === MaintenanceStatus.in_progress ? data.status : 'pending';
    return {
      ...data, description: data.requestDescription, category: legacyCategory, status, requestDate: data.createdAt,
      scheduledDate: data.scheduledAt, completedDate: data.completedAt,
      unitNumber: (apartment as { number: string }).number, notes: data.staffComment,
    };
  }
  return data;
}

function includeFor(path: string, user: Principal, requestedView: z.infer<typeof view>): Where | undefined {
  if (path === 'apartments') return apartmentChildren;
  if (path === 'announcements') return { reads: { where: { userId: user.id }, select: { userId: true } } };
  if (path === 'maintenance' && requestedView === 'ios') return { apartment: { select: { number: true } } };
}

function authorizeWrite(resource: Resource, user: Principal, operation: Operation): true | readonly string[] {
  if (resource.managers === Role.administrator && user.role !== Role.administrator) throw new HttpError(403, 'Administrator role required');
  if (user.role !== Role.resident) return true;
  const permission = resource.resident?.[operation];
  if (!permission || !user.apartmentId) throw new HttpError(403, 'Not allowed for this account');
  return permission;
}

function checkResidentFields(body: Where, user: Principal, permission: true | readonly string[]) {
  if (user.role !== Role.resident) return;
  const fields = Object.keys(body);
  if (fields.includes('apartmentId') || (permission !== true && fields.some((key) => !permission.includes(key)))) {
    throw new HttpError(403, 'One or more fields cannot be changed by residents');
  }
  if ('status' in body && body.status !== 'cancelled') throw new HttpError(403, 'Residents can only cancel this record');
  if ('isReported' in body && body.isReported !== true) throw new HttpError(403, 'Residents can only report posts');
}

async function apartmentLabel(db: PrismaClient, apartmentId: unknown) {
  if (apartmentId == null) return '';
  const apartment = await db.apartment.findUniqueOrThrow({ where: { id: uuid.parse(apartmentId) }, select: { number: true } });
  return apartment.number;
}

function authorizeDeliveryPickup(user: Principal, data: Where) {
  if (user.role !== Role.staff && wantsPickup(data)) {
    throw new HttpError(403, 'Only staff can mark a delivery picked up');
  }
}

async function deliveryRecipient(db: Prisma.TransactionClient, data: Where) {
  const apartmentId = uuid.parse(data.apartmentId);
  const { recipientId, recipientName } = data;
  const where = { apartmentId, role: Role.resident };
  const recipients = await db.user.findMany({ where, select: { id: true, name: true } });
  const matches = recipientId ? recipients.filter((user) => user.id === recipientId) :
    recipients.length === 1 ? recipients : recipients.filter((user) => user.name === recipientName);
  if (matches.length !== 1) {
    throw new HttpError(400, 'Select a resident of the delivery apartment as recipient', 'DELIVERY_RECIPIENT_REQUIRED');
  }
  return matches[0].name;
}

function visitorSegment(segment: z.infer<typeof visitorPage>['segment'], now: Date): Where {
  if (segment === 'upcoming') return { status: { in: liveVisitorStatuses }, expirationDate: { gte: now }, NOT: {
    status: VisitorStatus.active, arrivalDate: { lte: now },
  } };
  if (segment === 'active') return { status: VisitorStatus.active, arrivalDate: { lte: now }, expirationDate: { gte: now } };
  if (segment === 'history') return { OR: [
    { status: { in: [VisitorStatus.cancelled, VisitorStatus.completed] } }, { expirationDate: { lt: now } },
  ] };
  return {};
}

async function lockRow(tx: Prisma.TransactionClient, table: string, id: string) {
  await tx.$queryRaw`SELECT id FROM ${Prisma.raw(table)} WHERE id = ${id}::uuid FOR UPDATE`;
}

export function resourceRoutes(db: PrismaClient, now = () => new Date()) {
  const router = Router();

  router.get('/visitor-policy', (_req, res) => res.json({ durationHours }));

  router.get('/apartments/search', async (req, res) => {
    if (principal(req).role === Role.resident) throw new HttpError(403, 'Staff or administrator role required');
    const { q, apartmentId, limit, offset } = apartmentSearch.parse(req.query);
    const match = q ? { contains: q.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const } : undefined;
    const apartments = await db.apartment.findMany({
      where: {
        id: apartmentId,
        OR: match ? [
          { number: match }, { building: match }, { users: { some: { role: Role.resident, name: match } } },
        ] : undefined,
      },
      include: apartmentChildren,
      take: limit, skip: offset, orderBy: { id: 'asc' },
    });
    res.json(apartments);
  });

  router.get('/reservations/availability', async (req, res) => {
    const { area, date } = availabilityQuery.parse(req.query);
    const booked = await db.reservation.findMany({
      where: { area, date, status: { in: [ReservationStatus.pending, ReservationStatus.confirmed] } },
      select: { startTime: true, endTime: true },
      distinct: ['startTime', 'endTime'],
      orderBy: [{ startTime: 'asc' }, { endTime: 'asc' }],
    });
    res.json(booked);
  });

  router.put('/announcements/:id/read', async (req, res) => {
    const announcementId = uuid.parse(req.params.id);
    const userId = principal(req).id;
    if (!await db.announcement.findUnique({ where: { id: announcementId }, select: { id: true } })) {
      throw new HttpError(404, 'Resource not found');
    }
    await db.announcementRead.upsert({
      where: { userId_announcementId: { userId, announcementId } }, update: {}, create: { userId, announcementId },
    });
    res.sendStatus(204);
  });

  for (const [path, resource] of resourceEntries) {
    const operations = db[resource.model as keyof PrismaClient] as unknown as Delegate;
    const collection = '/' + path;
    const item = collection + '/:id';

    router.get(collection, async (req, res) => {
      const user = principal(req);
      const query = path === 'visitors' ? visitorPage.parse(req.query) : { ...page.parse(req.query), segment: undefined };
      const { segment } = query;
      const asOf = now();
      const records = await operations.findMany({
        where: { ...filter(resource, user, query.apartmentId), ...visitorSegment(segment, asOf) },
        take: query.limit, skip: query.offset,
        orderBy: segment ? [{ arrivalDate: segment === 'history' ? 'desc' : 'asc' }, { id: 'asc' }] : { id: 'asc' },
        include: includeFor(path, user, query.view),
      });
      res.json(records.map((row) => serialize(path, row, query.view, user.role, asOf)));
    });

    router.get(item, async (req, res) => {
      const user = principal(req);
      const id = uuid.parse(req.params.id);
      const query = z.object({ view }).strict().parse(req.query);
      const record = await operations.findFirst({
        where: { id, AND: [filter(resource, user)] }, include: includeFor(path, user, query.view),
      });
      if (!record) throw new HttpError(404, 'Resource not found');
      res.json(serialize(path, record, query.view, user.role, now()));
    });

    router.post(collection, async (req, res) => {
      const user = principal(req);
      const permission = authorizeWrite(resource, user, 'create');
      const body: Where = { ...z.object({}).passthrough().parse(req.body) };
      if (path === 'visitors') {
        delete body.accessCode;
        delete body.status;
      }
      if (path === 'maintenance') {
        delete body.requesterName;
        delete body.status;
        delete body.createdAt;
        delete body.completedAt;
      }
      if (path === 'community-posts') {
        delete body.authorName;
        delete body.authorApartment;
        delete body.createdAt;
      }
      checkResidentFields(body, user, permission);
      if (user.role === Role.resident) {
        body.apartmentId = user.apartmentId;
        if (path === 'reservations') {
          body.residentName = user.name;
          body.fee = reservationFees[z.nativeEnum(ReservationArea).parse(body.area)];
          body.reservationCode = crypto.randomUUID();
        }
      }
      const data: Where = resource.schema.strict().parse(body);
      const asOf = now();
      if (path === 'visitors') issueVisitorPass(data, asOf);
      if (path === 'maintenance') data.requesterName = user.name;
      if (path === 'community-posts') {
        data.authorName = user.name;
        data.authorApartment = await apartmentLabel(db, data.apartmentId);
      }
      if (path === 'deliveries') {
        authorizeDeliveryPickup(user, data);
        if (wantsPickup(data)) throw new HttpError(409, 'Record the delivery before picking it up', 'DELIVERY_NOT_READY');
        data.recipientName = await deliveryRecipient(db, data);
        delete data.recipientId;
        data.receivedAt = asOf;
        data.packageType ??= 'Encomenda';
      }
      if (path === 'payments') {
        if (data.status === PaymentStatus.paid) data.status = PaymentStatus.pending;
        delete data.paidDate;
      }
      if (path === 'messages') data.isFromUser = user.role === Role.resident;
      const row = await operations.create({ data, include: includeFor(path, user, 'model') });
      res.location('/api/v1' + collection + '/' + row.id).status(201).json(serialize(path, row, 'model', user.role, asOf));
    });

    router.patch(item, async (req, res) => {
      const user = principal(req);
      const id = uuid.parse(req.params.id);
      const permission = authorizeWrite(resource, user, 'update');
      const body: Where = { ...z.object({}).passthrough().parse(req.body) };
      if (path === 'visitors') delete body.accessCode;
      if (path === 'maintenance') {
        delete body.requesterName;
        delete body.createdAt;
      }
      if (path === 'community-posts') {
        delete body.authorName;
        delete body.authorApartment;
        delete body.createdAt;
      }
      checkResidentFields(body, user, permission);
      const data: Where = resource.schema.partial().strict().parse(body);
      if (path === 'community-posts' && data.apartmentId !== undefined) data.authorApartment = await apartmentLabel(db, data.apartmentId);
      if (path === 'deliveries') authorizeDeliveryPickup(user, data);
      if (!Object.keys(data).length) throw new HttpError(400, 'At least one field is required');
      const where = { id, AND: [filter(resource, user)] };
      const table = guardedTables[path];
      const row = table ? await db.$transaction(async (tx) => {
        await lockRow(tx, table, id);
        const delegate = tx[resource.model as keyof Prisma.TransactionClient] as unknown as Delegate;
        const current = await delegate.findFirst({ where });
        if (!current) throw new HttpError(404, 'Resource not found');
        const asOf = now();
        if (path === 'visitors') updateVisitor(current, data, asOf);
        if (path === 'maintenance') updateMaintenance(current, data, asOf);
        if (path === 'payments') updatePayment(current, data, user.id, asOf);
        if (path === 'deliveries') {
          if (data.apartmentId !== undefined || data.recipientName !== undefined || data.recipientId !== undefined) {
            data.recipientName = await deliveryRecipient(tx, { ...current, ...data });
          }
          delete data.recipientId;
          delete data.receivedAt;
          updateDelivery(current, data, asOf);
        }
        return delegate.update({ where, data });
      }) : await operations.update({ where, data, include: includeFor(path, user, 'model') });
      res.json(serialize(path, row, 'model', user.role, now()));
    });

    router.delete(item, async (req, res) => {
      const user = principal(req);
      authorizeWrite(resource, user, 'delete');
      const id = uuid.parse(req.params.id);
      const where = { id, AND: [filter(resource, user)] };
      if (path === 'payments') {
        await db.$transaction(async (tx) => {
          await lockRow(tx, '"Payment"', id);
          const current = await tx.payment.findUniqueOrThrow({ where: { id }, select: { status: true } });
          if (current.status === PaymentStatus.paid) throw new HttpError(409, 'A recorded payment cannot be deleted', 'PAYMENT_ALREADY_RECORDED');
          await tx.payment.delete({ where });
        });
      } else await operations.delete({ where });
      res.sendStatus(204);
    });
  }
  return router;
}

export function handleDatabaseError(error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2025') return new HttpError(404, 'Resource not found');
    if (error.code === 'P2002') return new HttpError(409, 'A record with those values already exists');
    if (error.code === 'P2003') return new HttpError(409, 'Operation conflicts with a related record');
    if (error.code === 'P2004' || (error.code === 'P2039' && checkViolation.safeParse(error.meta).success)) {
      return new HttpError(400, 'Record violates a database constraint');
    }
  }
}
