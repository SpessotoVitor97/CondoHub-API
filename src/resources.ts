import {
  AnnouncementCategory, CommunityCategory, DeliveryStatus, DocumentCategory, MaintenanceCategory,
  MaintenancePriority, MaintenanceStatus, NotificationType, PaymentMethod, PaymentStatus, Prisma,
  PrismaClient, ReservationArea, ReservationStatus, Role, VisitorStatus, VisitorType,
} from './generated/prisma/client';
import { Request, Router } from 'express';
import { z } from 'zod';
import { principal, Principal } from './auth';
import { clock, dateOnly, dateTime, HttpError, link, longText, money, strings, text, uuid } from './http';

type Row = Record<string, unknown> & { id: string };
type Where = Record<string, unknown>;
type Delegate = {
  findMany(args: { where: Where; take: number; skip: number; orderBy: { id: 'asc' }; include?: Where }): Promise<Row[]>;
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
    resident: { create: ['name', 'phone', 'arrivalDate', 'expirationDate', 'vehicle', 'accessCode', 'visitorType', 'notes'], update: ['name', 'phone', 'arrivalDate', 'expirationDate', 'vehicle', 'notes', 'status'], delete: true },
    schema: z.object({
      ...unit, name: text, phone: text, arrivalDate: dateTime, expirationDate: dateTime, vehicle: nullableText,
      accessCode: text, status: z.nativeEnum(VisitorStatus).optional(), visitorType: z.nativeEnum(VisitorType), notes: nullableText,
    }),
  },
  deliveries: {
    model: 'delivery', scope: 'unit',
    schema: z.object({
      ...unit, company: text, trackingNumber: text, receivedAt: dateTime, pickupAt: dateTime.nullable().optional(),
      status: z.nativeEnum(DeliveryStatus).optional(), recipientName: text, packageType: text, notes: nullableText,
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
      photos: strings.optional(), staffComment: nullableText, requesterName: text,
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
      ...unit, title: text, body: longText, category: z.nativeEnum(CommunityCategory), authorName: text, authorApartment: text,
      createdAt: dateTime.optional(), isReported: z.boolean().optional(), imageUrl: optionalLink,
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

function serialize(path: string, row: Row, requestedView: z.infer<typeof view>) {
  const { reads, apartment, ...data } = row;
  if (path === 'announcements') return { ...data, isRead: Array.isArray(reads) && reads.length > 0 };
  if (path === 'payments') return { ...data, amount: Number(data.amount) };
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

function checkResidentFields(req: Request, user: Principal, permission: true | readonly string[]) {
  if (user.role !== Role.resident || !req.body || typeof req.body !== 'object') return;
  const fields = Object.keys(req.body);
  if (fields.includes('apartmentId') || (permission !== true && fields.some((key) => !permission.includes(key)))) {
    throw new HttpError(403, 'One or more fields cannot be changed by residents');
  }
  if ('status' in req.body && req.body.status !== 'cancelled') throw new HttpError(403, 'Residents can only cancel this record');
  if ('isReported' in req.body && req.body.isReported !== true) throw new HttpError(403, 'Residents can only report posts');
}

function authorizeDeliveryPickup(user: Principal, data: Where) {
  if (user.role !== Role.staff && (data.status === DeliveryStatus.picked_up || data.pickupAt instanceof Date)) {
    throw new HttpError(403, 'Only staff can mark a delivery picked up');
  }
}

export function resourceRoutes(db: PrismaClient) {
  const router = Router();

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
      const query = page.parse(req.query);
      const records = await operations.findMany({
        where: filter(resource, user, query.apartmentId), take: query.limit, skip: query.offset, orderBy: { id: 'asc' },
        include: includeFor(path, user, query.view),
      });
      res.json(records.map((row) => serialize(path, row, query.view)));
    });

    router.get(item, async (req, res) => {
      const user = principal(req);
      const id = uuid.parse(req.params.id);
      const query = z.object({ view }).strict().parse(req.query);
      const record = await operations.findFirst({
        where: { id, AND: [filter(resource, user)] }, include: includeFor(path, user, query.view),
      });
      if (!record) throw new HttpError(404, 'Resource not found');
      res.json(serialize(path, record, query.view));
    });

    router.post(collection, async (req, res) => {
      const user = principal(req);
      const permission = authorizeWrite(resource, user, 'create');
      checkResidentFields(req, user, permission);
      const body: Where = { ...z.object({}).passthrough().parse(req.body) };
      if (user.role === Role.resident) {
        body.apartmentId = user.apartmentId;
        if (path === 'reservations') {
          body.residentName = user.name;
          body.fee = reservationFees[z.nativeEnum(ReservationArea).parse(body.area)];
          body.reservationCode = crypto.randomUUID();
        }
        if (path === 'maintenance') body.requesterName = user.name;
        if (path === 'community-posts') {
          const apartment = await db.apartment.findUniqueOrThrow({ where: { id: uuid.parse(user.apartmentId) } });
          body.authorName = user.name;
          body.authorApartment = apartment.number;
        }
      }
      const data: Where = resource.schema.strict().parse(body);
      if (path === 'deliveries') authorizeDeliveryPickup(user, data);
      if (path === 'messages') data.isFromUser = user.role === Role.resident;
      const row = await operations.create({ data, include: includeFor(path, user, 'model') });
      res.location('/api/v1' + collection + '/' + row.id).status(201).json(serialize(path, row, 'model'));
    });

    router.patch(item, async (req, res) => {
      const user = principal(req);
      const id = uuid.parse(req.params.id);
      const permission = authorizeWrite(resource, user, 'update');
      checkResidentFields(req, user, permission);
      const data: Where = resource.schema.partial().strict().parse(req.body);
      if (path === 'deliveries') authorizeDeliveryPickup(user, data);
      if (!Object.keys(data).length) throw new HttpError(400, 'At least one field is required');
      const where = { id, AND: [filter(resource, user)] };
      const row = await operations.update({ where, data, include: includeFor(path, user, 'model') });
      res.json(serialize(path, row, 'model'));
    });

    router.delete(item, async (req, res) => {
      const user = principal(req);
      authorizeWrite(resource, user, 'delete');
      const id = uuid.parse(req.params.id);
      await operations.delete({ where: { id, AND: [filter(resource, user)] } });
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
