import { randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { connectDatabase } from '../src/db';
import { Role } from '../src/generated/prisma/client';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !new URL(databaseUrl).pathname.endsWith('_test')) {
  throw new Error('Integration tests require DATABASE_URL pointing to a database ending in _test.');
}
const db = connectDatabase(databaseUrl);
const asOf = new Date('2029-12-31T12:00:00Z');
const apiAt = (time: Date) => request(createApp(db, 'integration-test-only-secret-with-at-least-32-bytes', () => time));
const api = apiAt(asOf);
const base = '/api/v1';
const fixturePassword = 'LocalIntegrationPassword123';
const runId = randomUUID();
const roles = [Role.resident, Role.staff, Role.administrator] as const;
const apartments = [randomUUID(), randomUUID()];
const emails = roles.map((role) => role + '+' + runId + '@condohub.example');
const token: Partial<Record<Role, string>> = {};
const use = (role: Role) => 'Bearer ' + token[role];

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(fixturePassword, 4);
  await db.apartment.createMany({
    data: apartments.map((id, index) => ({ id, number: String(index + 1), building: runId, floor: index + 1 })),
  });
  await db.user.createMany({
    data: roles.map((role, index) => ({
      email: emails[index], name: role, phone: '1234567', passwordHash, role,
      apartmentId: role === 'resident' ? apartments[0] : null,
    })),
  });
  for (const [index, role] of roles.entries()) {
    const response = await api.post(base + '/auth/login').send({ email: emails[index], password: fixturePassword }).expect(200);
    expect(response.body.user).toMatchObject({ role });
    expect(response.body.user).not.toHaveProperty('passwordHash');
    token[role] = response.body.accessToken;
  }
});

afterAll(async () => {
  try {
    await db.reservation.deleteMany({ where: { apartmentId: { in: apartments } } });
  } finally {
    await db.$disconnect();
  }
});

describe('health and role-based access', () => {
  it('checks PostgreSQL and rejects anonymous requests and invalid logins', async () => {
    await api.get('/health').expect(200, { status: 'ok' });
    await api.get(base + '/visitors').expect(401);
    await api.get(base + '/visitors').set('Authorization', 'Bearer invalid').expect(401);
    await api.post(base + '/auth/login').send({ email: emails[0], password: 'WrongLocalPassword123' }).expect(401);
  });

  it('allows self-service profile changes but restricts account and settings management', async () => {
    const me = await api.get(base + '/users/me?view=ios').set('Authorization', use('resident')).expect(200);
    expect(me.body).toMatchObject({ role: 'resident', apartmentId: apartments[0], profilePicture: null });
    for (const suffix of ['', '?view=ios']) {
      const administrator = await api.get(base + '/users/me' + suffix).set('Authorization', use('administrator')).expect(200);
      expect(administrator.body.role).toBe('administrator');
    }
    await api.patch(base + '/users/me').set('Authorization', use('resident')).send({ role: 'administrator' }).expect(400);
    await api.patch(base + '/users/me').set('Authorization', use('resident')).send({ name: 'Marina' }).expect(200);
    await api.get(base + '/users').set('Authorization', use('staff')).expect(403);
    await api.get(base + '/users').set('Authorization', use('administrator')).expect(200);
    await api.put(base + '/condo/settings').set('Authorization', use('staff')).send({ name: 'CondoHub', timeZone: 'UTC' }).expect(403);
    await api.put(base + '/condo/settings').set('Authorization', use('administrator')).send({ name: 'CondoHub', timeZone: 'UTC' }).expect(200);
    await api.get(base + '/condo/settings').set('Authorization', use('administrator')).expect(200, { name: 'CondoHub', timeZone: 'UTC' });

    const newEmail = 'new+' + runId + '@condohub.example';
    const newUser = await api.post(base + '/users').set('Authorization', use('administrator')).send({
      name: 'New resident', email: newEmail, password: fixturePassword, phone: '1234567', apartmentId: apartments[1],
    }).expect(201);
    await api.get(base + '/users/' + newUser.body.id).set('Authorization', use('administrator')).expect(200);
    await api.patch(base + '/users/' + newUser.body.id).set('Authorization', use('administrator')).send({ name: 'Updated resident' }).expect(200);
    const userPath = base + '/users/' + newUser.body.id;
    await api.patch(userPath).set('Authorization', use('administrator')).send({ role: 'admin' }).expect(400);
    await api.patch(userPath).set('Authorization', use('administrator')).send({ role: 'administrator' }).expect(200);
    await api.delete(userPath).set('Authorization', use('administrator')).expect(204);
  });

  it('lets residents read the facility time zone without accessing or changing other settings', async () => {
    const path = base + '/condo/settings';
    const settings = { name: 'CondoHub', timeZone: 'America/Sao_Paulo' };
    await api.put(path).set('Authorization', use('administrator')).send(settings).expect(200, settings);
    await api.get(path).expect(401);
    await api.get(path).set('Authorization', use('staff')).expect(200, { timeZone: settings.timeZone });
    await api.get(path).set('Authorization', use('resident')).expect(200, { timeZone: settings.timeZone });
    await api.put(path).set('Authorization', use('resident')).send({ ...settings, timeZone: 'UTC' }).expect(403);
    await api.get(path).set('Authorization', use('administrator')).expect(200, settings);
  });

  it('invalidates prior tokens when an administrator resets a password', async () => {
    const email = 'reset+' + runId + '@condohub.example';
    const newPassword = 'ReplacementIntegrationPassword123';
    const administrator = use('administrator');
    const created = await api.post(base + '/users').set('Authorization', administrator).send({
      name: 'Reset example', email, password: fixturePassword, phone: '1234567', apartmentId: apartments[0],
    }).expect(201);
    const login = (password: string) => api.post(base + '/auth/login').send({ email, password });
    const previousLogin = await login(fixturePassword).expect(200);
    const previousToken = 'Bearer ' + previousLogin.body.accessToken;
    const profile = (authorization: string) => api.get(base + '/users/me').set('Authorization', authorization);
    await profile(previousToken).expect(200);
    await api.patch(base + '/users/' + created.body.id).set('Authorization', administrator).send({ password: newPassword }).expect(200);
    await profile(previousToken).expect(401);
    await login(fixturePassword).expect(401);
    const newLogin = await login(newPassword).expect(200);
    await profile('Bearer ' + newLogin.body.accessToken).expect(200);
  });

  it('scopes tenant records on lists, direct reads, updates and deletes', async () => {
    const visitor = {
      name: 'Guest', phone: '11912345678', arrivalDate: '2030-01-01T15:00:00Z', expirationDate: '2030-01-01T17:00:00Z',
      visitorType: 'guest', accessCode: 'A250',
    };
    const foreign = await api.post(base + '/visitors').set('Authorization', use('staff')).send({ ...visitor, apartmentId: apartments[1] }).expect(201);
    const local = await api.post(base + '/visitors').set('Authorization', use('resident')).send(visitor).expect(201);
    expect(local.body).toMatchObject({ apartmentId: apartments[0], status: 'pending' });
    await api.post(base + '/visitors').set('Authorization', use('resident')).send({ ...visitor, apartmentId: apartments[1] }).expect(403);
    const list = await api.get(base + '/visitors').set('Authorization', use('resident')).expect(200);
    expect(list.body.map((row: { id: string }) => row.id)).toEqual([local.body.id]);
    await api.get(base + '/visitors?apartmentId=' + apartments[0].toUpperCase()).set('Authorization', use('resident')).expect(200, [local.body]);
    await api.get(base + '/visitors?apartmentId=' + apartments[1]).set('Authorization', use('resident')).expect(200, []);
    const foreignPath = base + '/visitors/' + foreign.body.id;
    await api.get(foreignPath).set('Authorization', use('resident')).expect(404);
    await api.patch(foreignPath).set('Authorization', use('resident')).send({ status: 'cancelled' }).expect(404);
    await api.delete(foreignPath).set('Authorization', use('resident')).expect(404);
    await api.get(foreignPath).set('Authorization', use('staff')).expect(200);
    await api.patch(base + '/visitors/' + local.body.id).set('Authorization', use('resident')).send({ status: 'active' }).expect(403);
    await api.patch(base + '/visitors/' + local.body.id).set('Authorization', use('resident')).send({ status: 'cancelled' }).expect(200);
    await api.post(base + '/visitors').set('Authorization', use('resident')).send({ ...visitor, expirationDate: '2030-01-01T14:00:00Z' }).expect(400);
  });

  it('validates payloads, keeps personal announcement receipts separate and protects condo resources', async () => {
    await api.get(base + '/visitors/not-a-uuid').set('Authorization', use('resident')).expect(400);
    await api.post(base + '/payments').set('Authorization', use('resident')).send({}).expect(403);
    await api.post(base + '/apartments').set('Authorization', use('staff')).send({}).expect(403);
    await api.post(base + '/announcements').set('Authorization', use('staff')).send({ title: 'Notice', body: 'Hello', category: 'invalid' }).expect(400);
    const announcement = await api.post(base + '/announcements').set('Authorization', use('staff')).send({
      title: 'Notice', body: 'Hello', category: 'general',
    }).expect(201);
    const path = base + '/announcements/' + announcement.body.id;
    await api.put(path + '/read').set('Authorization', use('resident')).expect(204);
    await api.put(path + '/read').set('Authorization', use('resident')).expect(204);
    expect((await api.get(path).set('Authorization', use('resident')).expect(200)).body.isRead).toBe(true);
    expect((await api.get(path).set('Authorization', use('staff')).expect(200)).body.isRead).toBe(false);
    await api.delete(path).set('Authorization', use('staff')).expect(204);
  });
});

describe('iOS compatibility and resource coverage', () => {
  const now = '2030-01-01T15:00:00.000Z';
  const fixtures = [
    ['deliveries', { company: 'Correios', trackingNumber: 'AB123', receivedAt: now, recipientName: 'Marina', packageType: 'Box' }],
    ['payments', { referenceMonth: '2030-01', amount: 550.10, dueDate: now, paymentMethod: 'pix' }],
    ['maintenance', { category: 'common_area', title: 'Gate', requestDescription: 'Gate jammed', priority: 'high', requesterName: 'staff' }],
    ['reservations', { area: 'party_room', date: '2030-01-01', startTime: '15:00', endTime: '17:00', numberOfPeople: 5, residentName: 'Marina' }],
    ['household-members', { name: 'Lucas', relationship: 'Sibling' }],
    ['pets', { name: 'Pipoca', species: 'Dog' }],
    ['vehicles', { licensePlate: 'ABC123', model: 'Hatch', color: 'Blue' }],
    ['notifications', { title: 'Package', body: 'Arrived', type: 'delivery' }],
    ['community-posts', { title: 'Swap', body: 'Trade books?', category: 'for_sale', authorName: 'staff', authorApartment: '1' }],
    ['messages', { text: 'Welcome' }],
    ['documents', { title: 'Rules', category: 'rules', fileType: 'PDF', fileSize: 100 }],
  ] as const;

  it.each(fixtures)('creates, lists, reads, updates and deletes %s', async (collection, fixture) => {
    const path = base + '/' + collection;
    const body = collection === 'documents' ? fixture : { ...fixture, apartmentId: apartments[0] };
    const created = await api.post(path).set('Authorization', use('staff')).send(body).expect(201);
    expect(created.body).toMatchObject(collection === 'deliveries' ? { ...fixture, receivedAt: asOf.toISOString() } : fixture);
    const item = path + '/' + created.body.id;
    const detail = await api.get(item + '?view=ios').set('Authorization', use('resident')).expect(200);
    const iosExpected: Record<string, object> = {
      deliveries: { carrier: 'Correios', deliveryDate: asOf.toISOString(), status: 'pending' },
      payments: { amount: 550.1, paymentMethod: 'pix' },
      maintenance: { description: 'Gate jammed', category: 'carpentry', status: 'pending', unitNumber: '1' },
      reservations: { facilityName: 'Party Room', reservationDate: '2030-01-01T15:00:00', endTime: '2030-01-01T17:00:00' },
      messages: { isFromUser: false },
    };
    expect(detail.body).toMatchObject({ id: created.body.id, ...iosExpected[collection] });
    const list = await api.get(path + '?view=ios&limit=100').set('Authorization', use('resident')).expect(200);
    expect(list.body).toEqual(expect.arrayContaining([expect.objectContaining({ id: created.body.id })]));
    await api.patch(item).set('Authorization', use('staff')).send(fixture).expect(200);
    await api.delete(item).set('Authorization', use('staff')).expect(204);
    await api.get(item).set('Authorization', use('resident')).expect(404);
  });

  it('only allows residents to read their apartment, including household relationships', async () => {
    const allowed = await api.get(base + '/apartments/' + apartments[0]).set('Authorization', use('resident')).expect(200);
    expect(allowed.body).toMatchObject({ householdMembers: [], pets: [], vehicles: [] });
    await api.get(base + '/apartments/' + apartments[1]).set('Authorization', use('resident')).expect(404);
  });
});

describe('shared backend rules', () => {
  it('selects the apartment per staff request without saving it in the session', async () => {
    const path = base + '/visitors';
    const authorization = use('staff');
    const visit = {
      name: 'Guest', phone: '11912345678', arrivalDate: '2035-01-15T12:00:00Z', expirationDate: '2035-01-15T14:00:00Z',
      accessCode: runId, visitorType: 'guest',
    };
    for (const apartmentId of apartments) {
      const created = await api.post(path).set('Authorization', authorization).send({ ...visit, apartmentId }).expect(201);
      expect(created.body.apartmentId).toBe(apartmentId);
      await api.post(path).set('Authorization', authorization).send(visit).expect(400);
      const list = await api.get(path).set('Authorization', authorization).query({ apartmentId }).expect(200);
      expect(list.body).toContainEqual(created.body);
      expect(list.body.every((entry: { apartmentId: string }) => entry.apartmentId === apartmentId)).toBe(true);
    }
  });

  it('lets residents read their own payments but not another unit’s payments or write payment records', async () => {
    const path = base + '/payments';
    const authorization = use('resident');
    const payment = { referenceMonth: '2035-01', amount: 120, dueDate: new Date('2035-01-15T00:00:00Z') };
    const own = await db.payment.create({ data: { ...payment, apartmentId: apartments[0] } });
    const other = await db.payment.create({ data: { ...payment, apartmentId: apartments[1] } });
    const list = await api.get(path).set('Authorization', authorization).expect(200);
    expect(list.body.map((item: { id: string }) => item.id)).toEqual([own.id]);
    await api.get(path + '/' + own.id).set('Authorization', authorization).expect(200);
    await api.get(path + '/' + other.id).set('Authorization', authorization).expect(404);
    await api.post(path).set('Authorization', authorization).send(payment).expect(403);
    await api.patch(path + '/' + own.id).set('Authorization', authorization).send({ status: 'paid' }).expect(403);
    await api.delete(path + '/' + own.id).set('Authorization', authorization).expect(403);
  });

  it('settles an overdue payment once on concurrent mock checkout and returns the original result on retry', async () => {
    const payment = await db.payment.create({ data: {
      apartmentId: apartments[0], referenceMonth: '2035-02', amount: 120.25, dueDate: asOf, status: 'overdue',
    } });
    const path = base + '/payments/' + payment.id + '/pay';
    const authorization = use('resident');
    const [first, concurrent] = await Promise.all(['pix', 'credit_card'].map((paymentMethod) =>
      api.post(path).set('Authorization', authorization).send({ paymentMethod }).expect(200)));
    expect(first.body).toMatchObject({
      id: payment.id, amount: 120.25, status: 'paid', paidDate: asOf.toISOString(),
      mock: true, mockTransactionId: expect.stringMatching(/^mock-/),
    });
    expect(['pix', 'credit_card']).toContain(first.body.paymentMethod);
    expect(concurrent.body).toEqual(first.body);
    const later = apiAt(new Date('2030-01-01'));
    await later.post(path).set('Authorization', authorization)
      .send({ paymentMethod: 'bank_slip', mockOutcome: 'declined' }).expect(200, first.body);
    const { id: actor } = await db.user.findUniqueOrThrow({ where: { email: emails[0] } });
    expect(await db.payment.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({
      paidDate: asOf, recordedById: actor, mockTransactionId: first.body.mockTransactionId,
      paymentMethod: first.body.paymentMethod,
    });
    const record = await api.get(base + '/payments/' + payment.id).set('Authorization', authorization).expect(200);
    expect(record.body).not.toHaveProperty('recordedById');
    expect(record.body).not.toHaveProperty('mockTransactionId');
  });

  it('simulates a decline without changing the payment and lets the resident try again', async () => {
    const payment = await db.payment.create({ data: {
      apartmentId: apartments[0], referenceMonth: '2035-03', amount: 120, dueDate: asOf,
    } });
    const path = base + '/payments/' + payment.id + '/pay';
    const authorization = use('resident');
    const declined = await api.post(path).set('Authorization', authorization)
      .send({ paymentMethod: 'bank_slip', mockOutcome: 'declined' }).expect(402);
    expect(declined.body).toMatchObject({ mock: true, code: 'MOCK_PAYMENT_DECLINED' });
    expect(await db.payment.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({
      status: 'pending', paidDate: null, paymentMethod: null, recordedById: null, mockTransactionId: null,
    });
    const paid = await api.post(path).set('Authorization', authorization).send({ paymentMethod: 'bank_slip' }).expect(200);
    expect(paid.body).toMatchObject({ status: 'paid', paymentMethod: 'bank_slip', mock: true });
    await api.patch(base + '/payments/' + payment.id).set('Authorization', use('staff'))
      .send({ amount: 121 }).expect(409).expect(({ body }) => expect(body.code).toBe('PAYMENT_ALREADY_RECORDED'));
    await apiAt(new Date('2030-01-01')).patch(base + '/payments/' + payment.id).set('Authorization', use('staff'))
      .send({ status: 'paid', paymentMethod: 'bank_slip' }).expect(200).expect(({ body }) => expect(body.paidDate).toBe(asOf.toISOString()));
    await api.post(path).set('Authorization', authorization).send({ paymentMethod: 'bank_slip' }).expect(200, paid.body);
  });

  it('scopes mock checkout to resident-owned unpaid records and validates the request', async () => {
    const path = base + '/payments/';
    const authorization = use('resident');
    const payment = { referenceMonth: '2035-04', amount: 120, dueDate: asOf };
    const [other, cancelled, paid, own] = await db.payment.createManyAndReturn({ data: [
      { ...payment, apartmentId: apartments[1] },
      { ...payment, apartmentId: apartments[0], status: 'cancelled' },
      { ...payment, apartmentId: apartments[0], status: 'paid' },
      { ...payment, apartmentId: apartments[0] },
    ] });
    const payload = { paymentMethod: 'pix' };
    await api.post(path + own.id + '/pay').send(payload).expect(401);
    for (const role of ['staff', 'administrator'] as const) {
      await api.post(path + own.id + '/pay').set('Authorization', use(role)).send(payload).expect(403);
    }
    for (const id of [other.id, randomUUID()]) {
      await api.post(path + id + '/pay').set('Authorization', authorization).send(payload)
        .expect(404).expect(({ body }) => expect(body.code).toBe('PAYMENT_NOT_FOUND'));
    }
    for (const id of [cancelled.id, paid.id]) {
      await api.post(path + id + '/pay').set('Authorization', authorization).send(payload)
        .expect(409).expect(({ body }) => expect(body.code).toBe('PAYMENT_NOT_PAYABLE'));
    }
    await api.post(path + own.id + '/pay').set('Authorization', authorization)
      .send({ ...payload, amount: 1 }).expect(400);
    expect(await db.payment.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ status: 'pending' });
  });

  it('records the actual receipt time when staff receive an expected delivery', async () => {
    const path = base + '/deliveries';
    const staff = use('staff');
    const recipient = await db.user.findUniqueOrThrow({ where: { email: emails[0] } });
    const expected = await api.post(path).set('Authorization', staff).send({
      apartmentId: apartments[0], company: 'Correios', trackingNumber: runId, recipientId: recipient.id, status: 'expected',
    }).expect(201);
    expect(expected.body).toMatchObject({ status: 'expected', receivedAt: asOf.toISOString() });

    const item = path + '/' + expected.body.id;
    const receivedAt = new Date('2029-12-31T13:00:00Z');
    const received = await apiAt(receivedAt).patch(item).set('Authorization', staff).send({
      status: 'received', receivedAt: '2029-12-31T12:45:00Z',
    }).expect(200);
    expect(received.body).toMatchObject({ status: 'received', receivedAt: receivedAt.toISOString() });
    const retry = await apiAt(new Date('2029-12-31T14:00:00Z')).patch(item).set('Authorization', staff)
      .send({ status: 'received' }).expect(200);
    expect(retry.body.receivedAt).toBe(receivedAt.toISOString());
  });

  it('allows only staff to set the picked-up status or timestamp on a delivery', async () => {
    const path = base + '/deliveries';
    const pickupAt = '2035-01-15T15:00:00.000Z';
    const recipient = await db.user.findUniqueOrThrow({ where: { email: emails[0] } });
    const delivery = {
      apartmentId: apartments[0], company: 'Correios', trackingNumber: runId, receivedAt: '2035-01-15T12:00:00Z',
      recipientId: recipient.id, recipientName: 'Resident', packageType: 'Box',
    };
    const administrator = use('administrator');
    const staff = use('staff');
    await api.post(path).set('Authorization', administrator).send({ ...delivery, status: 'picked_up' }).expect(403);
    await api.post(path).set('Authorization', administrator).send({ ...delivery, pickupAt }).expect(403);
    const created = await api.post(path).set('Authorization', administrator).send(delivery).expect(201);
    expect(created.body.recipientName).toBe(recipient.name);
    const item = path + '/' + created.body.id;
    await api.patch(item).set('Authorization', use('resident')).send({ status: 'picked_up' }).expect(403);
    await api.patch(item).set('Authorization', administrator).send({ status: 'picked_up' }).expect(403);
    await api.patch(item).set('Authorization', administrator).send({ pickupAt }).expect(403);
    await api.patch(item).set('Authorization', staff).send({ status: 'picked_up', pickupAt }).expect(409);
    await api.patch(item).set('Authorization', administrator).send({ status: 'ready_for_pickup' }).expect(200);
    await db.delivery.update({ where: { id: created.body.id }, data: { pickupAt: new Date('2029-12-31T11:45:00Z') } });
    const pickedUp = await api.patch(item).set('Authorization', staff).send({ status: 'picked_up', pickupAt }).expect(200);
    expect(pickedUp.body).toMatchObject({ status: 'picked_up', pickupAt: asOf.toISOString() });
    const retry = await apiAt(new Date('2029-12-31T13:00:00Z')).patch(item).set('Authorization', staff)
      .send({ status: 'picked_up', pickupAt }).expect(200);
    expect(retry.body).toMatchObject({ status: 'picked_up', pickupAt: asOf.toISOString() });
    await api.patch(item).set('Authorization', administrator).send({ notes: 'Front desk' }).expect(200);
  });

  it('does not offer public signup and restricts account creation to administrators', async () => {
    const payload = {
      name: 'New resident', email: 'no-signup+' + runId + '@condohub.example', password: fixturePassword,
      phone: '1234567', apartmentId: apartments[0],
    };
    await api.post(base + '/auth/signup').send(payload).expect(401);
    await api.post(base + '/auth/signup').set('Authorization', use('administrator')).send(payload).expect(404);
    await api.post(base + '/users').send(payload).expect(401);
    await api.post(base + '/users').set('Authorization', use('resident')).send(payload).expect(403);
    await api.post(base + '/users').set('Authorization', use('staff')).send(payload).expect(403);
    await api.post(base + '/users').set('Authorization', use('administrator')).send(payload).expect(201);
  });

  it('returns only booked times for an amenity across apartments', async () => {
    const date = new Date('2034-04-17');
    const reservation = {
      area: 'pool' as const, date, fee: 0, numberOfPeople: 2, reservationCode: runId, residentName: 'Private name',
    };
    await db.reservation.createMany({
      data: [
        { ...reservation, apartmentId: apartments[0], status: 'pending', startTime: '09:00', endTime: '10:00' },
        { ...reservation, apartmentId: apartments[1], status: 'confirmed', startTime: '11:00', endTime: '12:00' },
        { ...reservation, apartmentId: apartments[1], status: 'cancelled', startTime: '13:00', endTime: '14:00' },
        { ...reservation, apartmentId: apartments[1], status: 'completed', startTime: '14:00', endTime: '15:00' },
        { ...reservation, apartmentId: apartments[1], status: 'cancelled', startTime: '09:00', endTime: '10:00' },
        { ...reservation, apartmentId: apartments[1], status: 'confirmed', area: 'gym', startTime: '15:00', endTime: '16:00' },
        { ...reservation, apartmentId: apartments[1], status: 'confirmed', date: new Date('2034-04-18'), startTime: '16:00', endTime: '17:00' },
      ],
    });
    const path = base + '/reservations/availability';
    const query = { area: 'pool', date: '2034-04-17' };
    await api.get(path).query(query).expect(401);
    await api.get(path).set('Authorization', use('resident')).query({ ...query, area: 'unknown' }).expect(400);
    await api.get(path).set('Authorization', use('resident')).query(query).expect(200, [
      { startTime: '09:00', endTime: '10:00' },
      { startTime: '11:00', endTime: '12:00' },
    ]);
    await api.get(path + '?area=pool&date=2034-04-19').set('Authorization', use('resident')).expect(200, []);
  });

  it('lets staff and administrators list and search apartments without exposing the directory to residents', async () => {
    const number = '502-' + runId;
    const residentName = 'Marina ' + runId;
    await db.apartment.update({ where: { id: apartments[1] }, data: { number } });
    await db.user.update({ where: { email: emails[0] }, data: { name: residentName } });
    const path = base + '/apartments/search';
    await api.get(path).set('Authorization', use('resident')).expect(403);
    const ownApartments = await api.get(base + '/apartments').set('Authorization', use('resident')).expect(200);
    expect(ownApartments.body.map((row: { id: string }) => row.id)).toEqual([apartments[0]]);
    const staff = use('staff');
    const administrator = use('administrator');
    const list = await api.get(path).set('Authorization', staff).query({ limit: 1 }).expect(200);
    expect(list.body).toHaveLength(1);
    const byBuilding = await api.get(path).set('Authorization', staff).query({ q: runId.toUpperCase() }).expect(200);
    expect(byBuilding.body.map((row: { id: string }) => row.id).sort()).toEqual([...apartments].sort());
    const byNumber = await api.get(path).set('Authorization', staff).query({ q: number }).expect(200);
    expect(byNumber.body.map((row: { id: string }) => row.id)).toEqual([apartments[1]]);
    const byResident = await api.get(path).set('Authorization', administrator).query({ q: residentName.toUpperCase() }).expect(200);
    expect(byResident.body.map((row: { id: string }) => row.id)).toEqual([apartments[0]]);
  });
});

describe('write safety', () => {
  it('issues server-owned visitor passes without trusting old codes or initial status', async () => {
    const path = base + '/visitors';
    const authorization = use('resident');
    const body = {
      name: 'Guest', phone: '(11) 91234-5678', arrivalDate: asOf.toISOString(),
      expirationDate: '2029-12-31T14:00:00.000Z', visitorType: 'guest', accessCode: 'LEGACY', status: 'active',
    };
    await api.get(base + '/visitor-policy').set('Authorization', authorization)
      .expect(200, { durationHours: [1, 2, 4, 8, 12, 24] });
    for (const [change, code] of [
      [{ phone: '1234567' }, 'VISITOR_INVALID_PHONE'],
      [{ arrivalDate: '2029-12-31T11:00:00.000Z' }, 'VISITOR_START_IN_PAST'],
      [{ expirationDate: '2029-12-31T15:00:00.000Z' }, 'VISITOR_INVALID_DURATION'],
    ] as const) {
      const rejected = await api.post(path).set('Authorization', authorization).send({ ...body, ...change }).expect(400);
      expect(rejected.body.code).toBe(code);
    }
    const created = await api.post(path).set('Authorization', authorization).send(body).expect(201);
    const another = await api.post(path).set('Authorization', authorization).send(body).expect(201);
    expect(created.body.accessCode).toMatch(/^[A-F0-9]{12}$/);
    expect(another.body.accessCode).not.toBe(created.body.accessCode);
    expect(created.body).toMatchObject({
      status: 'pending', allowedActions: ['cancel'],
      accessPass: {
        qrPayload: 'condohub:visitor:v1:' + created.body.accessCode,
        validFrom: body.arrivalDate, validUntil: body.expirationDate, isValid: true,
      },
    });
    const item = path + '/' + created.body.id;
    await api.patch(item).set('Authorization', authorization).send({ status: 'active' }).expect(403);
    await api.patch(item).set('Authorization', use('staff')).send({ status: 'active' }).expect(200);
    const active = await api.get(path).query({ segment: 'active', limit: 1 }).set('Authorization', authorization)
      .expect(200).expect('X-Has-More', 'false');
    expect(active.body.map((pass: { id: string }) => pass.id)).toEqual([created.body.id]);
    const cancelled = await api.patch(item).set('Authorization', authorization).send({ status: 'cancelled' }).expect(200);
    expect(cancelled.body).toMatchObject({ status: 'cancelled', allowedActions: [], accessPass: { isValid: false } });
    const rejected = await api.patch(item).set('Authorization', use('staff')).send({ status: 'active' }).expect(409);
    expect(rejected.body.code).toBe('VISITOR_INVALID_TRANSITION');
    const history = await api.get(path).query({ segment: 'history' }).set('Authorization', authorization).expect(200);
    expect(history.body).toContainEqual(cancelled.body);
    const expired = await db.visitor.create({
      data: {
        name: 'Expired', phone: body.phone, visitorType: 'guest', accessCode: 'OLD', apartmentId: apartments[0],
        arrivalDate: new Date('2029-12-30T12:00Z'), expirationDate: new Date('2029-12-30T14:00Z'),
      },
    });
    const legacy = await api.get(path + '/' + expired.id).set('Authorization', authorization).expect(200);
    expect(legacy.body).toMatchObject({ accessCode: 'OLD', allowedActions: [], accessPass: { isValid: false, qrPayload: null } });
    await api.patch(path + '/' + expired.id).set('Authorization', authorization).send({ status: 'cancelled' }).expect(409);
  });

  it('derives community authorship and keeps apartment-free posts in staff scope', async () => {
    const path = base + '/community-posts';
    const post = { title: 'Community', body: 'Hello', category: 'general' };
    const legacy = { authorName: 'Impersonated', authorApartment: 'Fake' };
    const resident = await api.get(base + '/users/me').set('Authorization', use('resident')).expect(200);
    const [ownUnit, selectedUnit] = await Promise.all(apartments.map((id) => db.apartment.findUniqueOrThrow({ where: { id } })));
    const local = await api.post(path).set('Authorization', use('resident')).send({ ...post, ...legacy }).expect(201);
    expect(local.body).toMatchObject({ apartmentId: ownUnit.id, authorName: resident.body.name, authorApartment: ownUnit.number });
    const scoped = await api.post(path).set('Authorization', use('staff')).send({
      ...post, ...legacy, apartmentId: apartments[1],
    }).expect(201);
    expect(scoped.body).toMatchObject({ apartmentId: selectedUnit.id, authorName: 'staff', authorApartment: selectedUnit.number });
    const unscoped = await api.post(path).set('Authorization', use('administrator')).send(post).expect(201);
    expect(unscoped.body).toMatchObject({ apartmentId: null, authorName: 'administrator', authorApartment: '' });
    const item = path + '/' + unscoped.body.id;
    await api.get(item).set('Authorization', use('staff')).expect(200);
    await api.get(item).set('Authorization', use('resident')).expect(404);
    const list = await api.get(path).set('Authorization', use('resident')).expect(200);
    expect(list.body.map((row: { id: string }) => row.id)).toEqual([local.body.id]);
    const reassigned = await api.patch(item).set('Authorization', use('staff')).send({
      ...legacy, apartmentId: apartments[0],
    }).expect(200);
    expect(reassigned.body).toMatchObject({ authorName: 'administrator', authorApartment: ownUnit.number });
  });

  it('derives maintenance ownership and refuses cancellation after work starts', async () => {
    const path = base + '/maintenance';
    const fields = {
      title: 'Gate', requestDescription: 'Please inspect', category: 'common_area', priority: 'medium',
      requesterName: 'Forged', status: 'completed', completedAt: '2029-12-28T00:00:00.000Z',
    };
    const created = await api.post(path).set('Authorization', use('staff')).send({
      ...fields, apartmentId: apartments[0],
    }).expect(201);
    const item = path + '/' + created.body.id;
    expect(created.body).toMatchObject({ requesterName: 'staff', status: 'reported', completedAt: null });
    await api.patch(item).set('Authorization', use('staff')).send({ status: 'in_progress' }).expect(200);
    const denied = await api.patch(item).set('Authorization', use('resident')).send({ status: 'cancelled' }).expect(409);
    expect(denied.body.code).toBe('MAINTENANCE_INVALID_TRANSITION');
    const completed = await api.patch(item).set('Authorization', use('staff')).send({
      status: 'completed', completedAt: fields.completedAt,
    }).expect(200);
    expect(completed.body.completedAt).toBe(asOf.toISOString());
    await api.patch(item).set('Authorization', use('staff')).send({ status: 'reported' }).expect(409);
    const reported = await api.post(path).set('Authorization', use('resident')).send(fields).expect(201);
    await api.patch(path + '/' + reported.body.id).set('Authorization', use('resident')).send({ status: 'cancelled' }).expect(200);
  });

  it('records unpaid payments once with a server timestamp and privileged actor', async () => {
    const path = base + '/payments';
    const legacyDate = '2029-12-15T00:00:00Z';
    const created = await api.post(path).set('Authorization', use('administrator')).send({
      apartmentId: apartments[0], referenceMonth: '2030-01', amount: 50, dueDate: '2030-01-15',
      status: 'paid', paidDate: legacyDate,
    }).expect(201);
    expect(created.body).toMatchObject({ status: 'pending', paidDate: null });
    const item = path + '/' + created.body.id;
    const missing = await api.patch(item).set('Authorization', use('staff')).send({ status: 'paid' }).expect(400);
    expect(missing.body.code).toBe('PAYMENT_METHOD_REQUIRED');
    const request = { status: 'paid', paymentMethod: 'pix', paidDate: legacyDate };
    const incoming = await Promise.all([use('staff'), use('administrator')].map((authorization) =>
      api.patch(item).set('Authorization', authorization).send(request).expect(200),
    ));
    expect(incoming[0].body).toMatchObject({ status: 'paid', paymentMethod: 'pix', paidDate: asOf.toISOString() });
    expect(incoming[1].body).toEqual(incoming[0].body);
    const stored = await db.payment.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(stored.recordedById).not.toBeNull();
    expect(incoming[0].body).not.toHaveProperty('recordedById');
    await api.patch(item).set('Authorization', use('administrator')).send({ status: 'cancelled' }).expect(409);
    await api.patch(item).set('Authorization', use('administrator')).send({ amount: 60 }).expect(409);
    await api.delete(item).set('Authorization', use('administrator')).expect(409);
  });
});

describe('reservation authority', () => {
  const asOf = new Date('2029-12-31T21:00:30Z');
  const api = apiAt(asOf);
  const path = base + '/reservations';
  const resident = use.bind(null, 'resident');
  const staff = use.bind(null, 'staff');
  const manager = use.bind(null, 'administrator');
  const booking = { area: 'meeting_room', date: '2030-01-03', startTime: '09:15', endTime: '10:20' };

  it('publishes the authenticated catalog and the opt-in availability envelope', async () => {
    await api.get(base + '/reservation-areas').expect(401);
    const catalog = await api.get(base + '/reservation-areas').set('Authorization', resident()).expect(200);
    expect(catalog.body).toHaveLength(7);
    expect(catalog.body).toContainEqual({
      id: 'meeting_room', label: 'Meeting Room', openingWindows: [{ opensAt: '08:00', closesAt: '20:00' }],
      capacity: 10, feeMinor: 5000, currency: 'BRL', slotMinutes: 30, bookable: true, defaultPartySize: 1,
    });
    await api.get(path + '/availability').set('Authorization', resident()).query({
      area: 'pool', date: '2034-04-17', version: '2',
    }).expect(200, {
      area: 'pool', date: '2034-04-17', timeZone: 'America/Sao_Paulo', asOf: asOf.toISOString(),
      openingWindows: [{ opensAt: '06:00', closesAt: '22:00' }],
      bookedSlots: [{ startTime: '09:00', endTime: '10:00' }, { startTime: '11:00', endTime: '12:00' }],
    });
  });

  it('validates all roles and derives the default party size, status, fee and booking code', async () => {
    const invalid = [
      [{ area: 'unknown' }, 'RESERVATION_INVALID_AREA'],
      [{ date: '0000-01-01' }, 'RESERVATION_INVALID_REQUEST'],
      [{ startTime: '07:59' }, 'RESERVATION_OUTSIDE_HOURS'],
      [{ endTime: '20:01' }, 'RESERVATION_OUTSIDE_HOURS'],
      [{ endTime: booking.startTime }, 'RESERVATION_INVALID_INTERVAL'],
      [{ numberOfPeople: 11 }, 'RESERVATION_CAPACITY_EXCEEDED'],
      [{ numberOfPeople: 0 }, 'RESERVATION_INVALID_REQUEST'],
    ] as const;
    for (const [changes, code] of invalid) {
      const failure = await api.post(path).set('Authorization', manager()).send({
        ...booking, apartmentId: apartments[1], ...changes,
      }).expect(400);
      expect(failure.body.code).toBe(code);
    }
    const created = await api.post(path).set('Authorization', staff()).send({
      ...booking, apartmentId: apartments[1], startTime: '18:43', endTime: '20:00',
    }).expect(201);
    expect(created.body).toMatchObject({
      status: 'pending', numberOfPeople: 1, residentName: 'staff', fee: 50, feeMinor: 5000, currency: 'BRL',
      allowedActions: ['cancel', 'confirm'], reservationCode: expect.stringMatching(/^[a-f0-9-]{36}$/),
    });
    const item = path + '/' + created.body.id;
    await api.get(item).set('Authorization', resident()).expect(404);
    await api.patch(item).set('Authorization', resident()).send({ status: 'cancelled' }).expect(404);
    await api.delete(item).set('Authorization', resident()).expect(403);
    const failure = await api.patch(item).set('Authorization', staff()).send({ numberOfPeople: 11 }).expect(400);
    expect(failure.body.code).toBe('RESERVATION_CAPACITY_EXCEEDED');
    const moved = await api.patch(item).set('Authorization', staff()).send({ area: 'coworking' }).expect(200);
    expect(moved.body).toMatchObject({ fee: 0, feeMinor: 0, reservationCode: created.body.reservationCode });
  });

  it('ignores stale staff create fields while keeping price and booking code read-only on update', async () => {
    const fields = { fee: 0, reservationCode: 'client-code', status: 'confirmed' };
    const created = await api.post(path).set('Authorization', staff()).send({
      ...booking, ...fields, date: '2030-01-05', apartmentId: apartments[1],
    }).expect(201);
    expect(created.body).toMatchObject({ fee: 50, feeMinor: 5000, status: 'pending' });
    expect(created.body.reservationCode).toMatch(/^[a-f0-9-]{36}$/);
    const item = path + '/' + created.body.id;
    for (const body of [{ fee: fields.fee }, { reservationCode: fields.reservationCode }]) {
      const rejected = await api.patch(item).set('Authorization', staff()).send(body).expect(400);
      expect(rejected.body.code).toBe('RESERVATION_INVALID_REQUEST');
    }
    await api.get(item).set('Authorization', staff()).expect(200, created.body);
  });

  it('allows adjacent bookings and rejects concurrent collisions and conflicting moves across apartments', async () => {
    const attempts = await Promise.all(apartments.map((apartmentId) =>
      api.post(path).set('Authorization', staff()).send({ ...booking, apartmentId }),
    ));
    expect(attempts.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(attempts.find(({ status }) => status === 409)?.body.code).toBe('RESERVATION_OVERLAP');
    const first = attempts.find(({ status }) => status === 201)!.body;
    const adjacent = await api.post(path).set('Authorization', staff()).send({
      ...booking, apartmentId: apartments[1], startTime: booking.endTime, endTime: '11:45',
    }).expect(201);
    const firstPath = path + '/' + first.id;
    const sameRow = await Promise.all([1, 2].map(() =>
      api.patch(firstPath).set('Authorization', staff()).send({ status: 'confirmed' }),
    ));
    expect(sameRow.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(sameRow.find(({ status }) => status === 409)?.body.code).toBe('RESERVATION_INVALID_TRANSITION');
    const rejected = await api.patch(path + '/' + adjacent.body.id).set('Authorization', staff()).send({
      startTime: '10:19', status: 'confirmed',
    }).expect(409);
    expect(rejected.body.code).toBe('RESERVATION_OVERLAP');
    const unchanged = await api.get(path + '/' + adjacent.body.id).set('Authorization', staff()).expect(200);
    expect(unchanged.body).toMatchObject({ startTime: booking.endTime, status: 'pending' });
    await api.patch(firstPath).set('Authorization', staff()).send({ status: 'cancelled' }).expect(200);
    await api.patch(path + '/' + adjacent.body.id).set('Authorization', staff()).send({
      startTime: '10:19', status: 'confirmed',
    }).expect(200);
    await api.delete(firstPath).set('Authorization', staff()).expect(204);
    await api.delete(path + '/' + adjacent.body.id).set('Authorization', staff()).expect(204);
  });

  it('uses the condo-local date and clock for validation, allowed actions, and segment ordering', async () => {
    const settings = base + '/condo/settings';
    await api.put(settings).set('Authorization', manager()).send({ name: 'CondoHub', timeZone: 'Asia/Tokyo' }).expect(200);
    try {
      const area = 'pool';
      const date = '2030-01-01';
      const past = await api.post(path).set('Authorization', resident()).send({
        area, date, startTime: '06:00', endTime: '06:15',
      }).expect(400);
      expect(past.body.code).toBe('RESERVATION_START_IN_PAST');
      const existing = {
        area, date: new Date(date), fee: 0, reservationCode: runId, numberOfPeople: 1, residentName: 'Marina',
        apartmentId: apartments[0],
      } as const;
      const [ended, ongoing, cancelled] = await Promise.all([
        db.reservation.create({ data: { ...existing, date: new Date('2029-12-31'), startTime: '20:00', endTime: '21:00' } }),
        db.reservation.create({ data: { ...existing, startTime: '06:00', endTime: '06:01' } }),
        db.reservation.create({ data: { ...existing, status: 'cancelled', startTime: '06:04', endTime: '06:05' } }),
      ]);
      const future = await api.post(path).set('Authorization', resident()).send({
        area, date, startTime: '06:01', endTime: '06:04',
      }).expect(201);
      expect(future.body).toMatchObject({
        date, startsAt: '2029-12-31T21:01:00.000Z', endsAt: '2029-12-31T21:04:00.000Z',
        timeZone: 'Asia/Tokyo', allowedActions: ['cancel'],
      });
      const upcoming = await api.get(path).query({ segment: 'upcoming', limit: 2 }).set('Authorization', resident())
        .expect(200).expect('X-Has-More', 'true').expect('X-Next-Offset', '2');
      expect(upcoming.body.map(({ id }: { id: string }) => id)).toEqual([ongoing.id, future.body.id]);
      const history = await api.get(path).query({ segment: 'history' }).set('Authorization', resident()).expect(200);
      expect(history.body.map(({ id }: { id: string }) => id)).toEqual([cancelled.id, ended.id]);
      const forbidden = await api.patch(path + '/' + future.body.id).set('Authorization', resident()).send({ status: 'confirmed' }).expect(403);
      expect(forbidden.body.code).toBe('RESERVATION_FORBIDDEN');
      const expired = await api.patch(path + '/' + ended.id).set('Authorization', resident()).send({ status: 'cancelled' }).expect(409);
      expect(expired.body.code).toBe('RESERVATION_INVALID_TRANSITION');
      const cancelOngoing = await api.patch(path + '/' + ongoing.id).set('Authorization', resident()).send({ status: 'cancelled' }).expect(200);
      expect(cancelOngoing.body.allowedActions).toEqual([]);
      await api.patch(path + '/' + ongoing.id).set('Authorization', staff()).send({ status: 'confirmed' }).expect(409);
    } finally {
      await api.put(settings).set('Authorization', manager()).send({ name: 'CondoHub', timeZone: 'America/Sao_Paulo' }).expect(200);
    }
  });

  it('uses compact offset settings as hours and minutes', async () => {
    const settings = base + '/condo/settings';
    await api.put(settings).set('Authorization', manager()).send({ name: 'CondoHub', timeZone: '+0530' }).expect(200);
    try {
      const created = await api.post(path).set('Authorization', resident()).send({
        area: 'gym', date: '2030-01-04', startTime: '05:00', endTime: '05:30',
      }).expect(201);
      expect(created.body).toMatchObject({
        timeZone: '+0530', startsAt: '2030-01-03T23:30:00.000Z', endsAt: '2030-01-04T00:00:00.000Z',
      });
    } finally {
      await api.put(settings).set('Authorization', manager()).send({ name: 'CondoHub', timeZone: 'America/Sao_Paulo' }).expect(200);
    }
  });

  it('uses the seeded time zone for reservation reads and writes before settings exist', async () => {
    const settings = await db.condoSettings.delete({ where: { id: 1 } });
    const slot = { area: 'gym', date: '2029-12-31', startTime: '18:01', endTime: '18:30' };
    const timeZone = 'America/Sao_Paulo';
    let item: string | undefined;
    try {
      const past = await api.post(path).set('Authorization', resident()).send({ ...slot, startTime: '18:00' }).expect(400);
      expect(past.body.code).toBe('RESERVATION_START_IN_PAST');
      const created = await api.post(path).set('Authorization', resident()).send(slot).expect(201);
      item = path + '/' + created.body.id;
      expect(created.body).toMatchObject({ timeZone, startsAt: '2029-12-31T21:01:00.000Z' });
      const updated = await api.patch(item).set('Authorization', staff()).send({ startTime: '18:02' }).expect(200);
      expect(updated.body).toMatchObject({ timeZone, startsAt: '2029-12-31T21:02:00.000Z' });
      await api.get(item).set('Authorization', resident()).expect(200);
      const upcoming = await api.get(path).set('Authorization', resident()).query({ segment: 'upcoming' }).expect(200);
      expect(upcoming.body).toContainEqual(expect.objectContaining({ id: created.body.id, timeZone }));
      const availability = await api.get(path + '/availability').set('Authorization', resident())
        .query({ area: slot.area, date: slot.date, version: '2' }).expect(200);
      expect(availability.body).toMatchObject({ timeZone, bookedSlots: [{ startTime: '18:02', endTime: slot.endTime }] });
    } finally {
      await db.condoSettings.create({ data: settings });
      if (item) await api.delete(item).set('Authorization', staff()).expect(204);
    }
  });

  it('uses region rules for existing and newly configured time zone aliases', async () => {
    const settings = base + '/condo/settings';
    const values = { name: 'CondoHub', timeZone: 'CET' };
    try {
      await db.condoSettings.update({ where: { id: 1 }, data: { timeZone: 'US/Pacific-New' } });
      await api.get(settings).set('Authorization', resident()).expect(200, { timeZone: 'America/Los_Angeles' });
      const created = await api.post(path).set('Authorization', resident()).send({
        area: 'gym', date: '2030-07-01', startTime: '10:00', endTime: '10:30',
      }).expect(201);
      expect(created.body).toMatchObject({ timeZone: 'America/Los_Angeles', startsAt: '2030-07-01T17:00:00.000Z' });
      await api.get(path + '/' + created.body.id).set('Authorization', resident()).expect(200, created.body);

      await api.put(settings).set('Authorization', manager()).send(values).expect(200, {
        ...values, timeZone: 'Europe/Brussels',
      });
      const summer = await api.get(path + '/' + created.body.id).set('Authorization', resident()).expect(200);
      expect(summer.body).toMatchObject({ timeZone: 'Europe/Brussels', startsAt: '2030-07-01T08:00:00.000Z' });
    } finally {
      await api.put(settings).set('Authorization', manager()).send({ ...values, timeZone: 'America/Sao_Paulo' }).expect(200);
    }
  });
});

describe('dashboard and efficient reads', () => {
  const asOf = new Date('2030-01-02T01:00:00Z');
  const dashboard = request(createApp(db, 'integration-test-only-secret-with-at-least-32-bytes', () => asOf));
  const [own, other] = [randomUUID(), randomUUID()];
  const home = base + '/home/summary';
  const payments = base + '/payments';
  const notifications = base + '/notifications';
  let resident: string;
  let previousZone: string;
  const date = (time: string) => new Date('2030-01-02T' + time + ':00Z');
  const ids = (rows: { id: string }[]) => rows.map(({ id }) => id);

  beforeAll(async () => {
    const { timeZone } = await db.condoSettings.findUniqueOrThrow({
      where: { id: 1 }, select: { timeZone: true },
    });
    previousZone = timeZone;
    await db.condoSettings.update({ where: { id: 1 }, data: { timeZone: 'America/New_York' } });
    await db.apartment.createMany({ data: [
      { id: own, building: runId, number: '3', floor: 3 }, { id: other, building: runId, number: '4', floor: 4 },
    ] });
    const email = 'dashboard+' + runId + '@condohub.example';
    await db.user.create({ data: {
      email, name: 'Dashboard resident', apartmentId: own, phone: '1234567', passwordHash: await bcrypt.hash(fixturePassword, 4),
    } });
    const login = await dashboard.post(base + '/auth/login').send({ email, password: fixturePassword }).expect(200);
    resident = 'Bearer ' + login.body.accessToken;
  });

  afterAll(async () => {
    try {
      await db.reservation.deleteMany({ where: { apartmentId: { in: [own, other] } } });
    } finally {
      await db.condoSettings.update({ where: { id: 1 }, data: { timeZone: previousZone } });
    }
  });

  it('scopes dashboards and totals, and ranks bounded Home items in facility time', async () => {
    const staff = use('staff');
    await dashboard.get(home).expect(401);
    await dashboard.get(home).set('Authorization', staff).expect(400);
    await dashboard.get(home).set('Authorization', staff).query({ apartmentId: randomUUID() }).expect(404);
    await dashboard.get(home).set('Authorization', resident).query({ apartmentId: other }).expect(403);
    const before = await dashboard.get(home).set('Authorization', resident).expect(200);
    const notice = await db.announcement.create({
      data: { title: runId, body: 'Notice', category: 'important', createdAt: asOf },
    });
    try {
      const payment = { apartmentId: own, referenceMonth: '2030-01' };
      const [overdue, pending, paid, cancelled] = await db.payment.createManyAndReturn({ data: [
        { ...payment, amount: 0.1, status: 'overdue', dueDate: date('00:00') },
        { ...payment, amount: 0.2, status: 'pending', dueDate: date('00:30') },
        { ...payment, amount: 3, status: 'paid', dueDate: date('02:00'), paidDate: date('00:45') },
        { ...payment, amount: 4, status: 'cancelled', dueDate: date('01:00') },
        { ...payment, amount: 20, apartmentId: other, dueDate: date('00:00') },
      ] });
      await db.appNotification.createMany({ data: [
        { apartmentId: own, title: 'Unread', body: 'Notice', type: 'general' },
        { apartmentId: own, title: 'Read', body: 'Notice', type: 'general', isRead: true },
        { apartmentId: other, title: 'Other', body: 'Notice', type: 'general' },
      ] });
      const reservation = {
        apartmentId: own, area: 'gym', date: new Date('2030-01-01'), reservationCode: runId,
        fee: 0, numberOfPeople: 1, residentName: 'Resident',
      } as const;
      const [ongoing, ended] = await db.reservation.createManyAndReturn({ data: [
        { ...reservation, startTime: '19:45', endTime: '20:15' },
        { ...reservation, area: 'pool', startTime: '19:00', endTime: '20:00' },
      ] });
      const visit = { apartmentId: own, name: 'Visitor', phone: '1234567890', visitorType: 'guest', accessCode: 'private' } as const;
      const [far, nearest, next, active, expired] = await db.visitor.createManyAndReturn({ data: [
        { ...visit, arrivalDate: date('03:00'), expirationDate: date('04:00') },
        { ...visit, arrivalDate: date('01:10'), expirationDate: date('02:00') },
        { ...visit, arrivalDate: date('01:20'), expirationDate: date('02:00') },
        { ...visit, arrivalDate: date('00:30'), expirationDate: date('01:10'), status: 'active' },
        { ...visit, arrivalDate: date('00:15'), expirationDate: date('00:45') },
      ] });
      const maintenance = {
        apartmentId: own, category: 'security', title: 'Repair', requestDescription: 'Repair', priority: 'high', requesterName: 'Resident',
      } as const;
      const [unscheduled, scheduled, past, complete] = await db.maintenanceRequest.createManyAndReturn({ data: [
        maintenance,
        { ...maintenance, scheduledAt: date('01:15'), status: 'scheduled' },
        { ...maintenance, scheduledAt: date('00:50') },
        { ...maintenance, scheduledAt: date('01:05'), status: 'completed' },
      ] });
      const delivery = { apartmentId: own, company: 'Post', trackingNumber: runId, recipientName: 'Resident', packageType: 'Box' };
      const [uncollected, collected, legacyPickup, nextDay] = await db.delivery.createManyAndReturn({ data: [
        { ...delivery, receivedAt: date('00:15') },
        { ...delivery, receivedAt: date('00:30'), status: 'picked_up', pickupAt: date('01:15') },
        { ...delivery, receivedAt: date('02:10'), status: 'picked_up' },
        { ...delivery, receivedAt: date('05:00') },
      ] });

      const balance = { currency: 'BRL', outstandingTotalMinor: 30, pendingCount: 1, overdueCount: 1, paidCount: 1 };
      const summary = await dashboard.get(home).set('Authorization', resident).expect(200);
      expect(summary.body).toMatchObject({
        apartmentId: own, asOf: asOf.toISOString(), timeZone: 'America/New_York', payments: balance,
        unreadNotificationCount: 1, unreadAnnouncementCount: before.body.unreadAnnouncementCount + 1, activeMaintenanceCount: 3,
        importantAnnouncement: { id: notice.id, isRead: false },
      });
      expect(summary.body.upcomingItems).toEqual([
        { id: ongoing.id, kind: 'reservation', area: 'gym', title: 'Gym', date: date('00:45').toISOString() },
        { id: nearest.id, kind: 'visitor', title: 'Visitor', date: date('01:10').toISOString() },
        { id: scheduled.id, kind: 'maintenance', title: 'Repair', date: date('01:15').toISOString() },
        { id: next.id, kind: 'visitor', title: 'Visitor', date: date('01:20').toISOString() },
      ]);
      expect(ids(summary.body.pendingDeliveries)).toEqual([nextDay.id, uncollected.id]);
      await dashboard.put(base + '/announcements/' + notice.id + '/read').set('Authorization', resident).expect(204);
      const read = await dashboard.get(home).set('Authorization', resident).expect(200);
      expect(read.body).toMatchObject({ importantAnnouncement: { id: notice.id, isRead: true }, unreadAnnouncementCount: before.body.unreadAnnouncementCount });
      expect(ids(read.body.recentUnreadAnnouncements)).not.toContain(notice.id);
      const staffSummary = await dashboard.get(home).set('Authorization', staff).query({ apartmentId: other }).expect(200);
      expect(staffSummary.body).toMatchObject({
        apartmentId: other, payments: { outstandingTotalMinor: 2000 }, activeMaintenanceCount: 0,
        upcomingItems: [], importantAnnouncement: { id: notice.id, isRead: false },
      });
      await dashboard.get(home).set('Authorization', staff).query({ apartmentId: own }).expect(200);
      await dashboard.get(payments + '/summary').set('Authorization', resident).expect(200, { apartmentId: own, asOf: asOf.toISOString(), ...balance });
      await dashboard.get(notifications + '/summary').set('Authorization', staff).query({ apartmentId: own })
        .expect(200, { apartmentId: own, asOf: asOf.toISOString(), unreadCount: 1 });

      const list = async (collection: string, query: object) =>
        (await dashboard.get(base + '/' + collection).set('Authorization', resident).query(query).expect(200)).body;
      expect(ids(await list('payments', { segment: 'outstanding' }))).toEqual([overdue.id, pending.id]);
      expect(ids(await list('payments', { segment: 'history' }))).toEqual([cancelled.id, paid.id]);
      expect(await list('payments', { segment: 'history', apartmentId: other })).toEqual([]);
      expect(await list('reservations', { segment: 'upcoming', view: 'ios' })).toEqual([
        expect.objectContaining({ id: ongoing.id, facilityName: 'Gym', reservationDate: '2030-01-01T19:45:00' }),
      ]);
      expect(ids(await list('reservations', { segment: 'history' }))).toEqual([ended.id]);
      expect(ids(await list('visitors', { segment: 'upcoming' }))).toEqual([nearest.id, next.id, far.id]);
      const visitorPage = await dashboard.get(base + '/visitors').set('Authorization', resident)
        .query({ segment: 'upcoming', limit: 1 }).expect(200).expect('X-Has-More', 'true').expect('X-Next-Offset', '1');
      expect(ids(visitorPage.body)).toEqual([nearest.id]);
      expect(ids(await list('visitors', { segment: 'active' }))).toEqual([active.id]);
      expect(ids(await list('visitors', { segment: 'history' }))).toEqual([expired.id]);
      expect(ids(await list('maintenance', { segment: 'active', priority: 'high' })).sort()).toEqual([unscheduled.id, scheduled.id, past.id].sort());
      expect(ids(await list('maintenance', { segment: 'history' }))).toEqual([complete.id]);
      expect(ids(await list('deliveries', { segment: 'pending', receivedOn: '2030-01-01' }))).toEqual([uncollected.id]);
      expect(ids(await list('deliveries', { segment: 'history', receivedOn: '2030-01-01', receivedSince: date('00:30').toISOString() })))
        .toEqual([legacyPickup.id, collected.id]);
      expect(await list('notifications', { unread: 'false' })).toEqual([expect.objectContaining({ title: 'Read' })]);

      await apiAt(date('01:05')).post(payments + '/' + overdue.id + '/pay').set('Authorization', resident)
        .send({ paymentMethod: 'pix' }).expect(200).expect(({ body }) => expect(body).toMatchObject({ status: 'paid', mock: true }));
      const afterCheckout = { ...balance, outstandingTotalMinor: 20, overdueCount: 0, paidCount: 2 };
      await dashboard.get(payments + '/summary').set('Authorization', resident)
        .expect(200, { apartmentId: own, asOf: asOf.toISOString(), ...afterCheckout });
      await dashboard.get(home).set('Authorization', resident)
        .expect(200).expect(({ body }) => expect(body.payments).toEqual(afterCheckout));
      expect(ids(await list('payments', { segment: 'outstanding' }))).toEqual([pending.id]);
      const history = await dashboard.get(payments).set('Authorization', resident).query({ segment: 'history', limit: 1 })
        .expect(200).expect('X-Has-More', 'true').expect('X-Next-Offset', '1');
      expect(history.body).toMatchObject([{ id: overdue.id, status: 'paid' }]);
      expect(history.body[0]).not.toHaveProperty('mockTransactionId');
    } finally {
      await db.announcement.delete({ where: { id: notice.id } });
    }
  });

  it('compares reservation and delivery cutoffs as instants in a non-UTC database session', async () => {
    const url = new URL(databaseUrl);
    url.searchParams.set('options', '-c timezone=America/Los_Angeles');
    const nonUtc = connectDatabase(url.toString());
    const api = request(createApp(nonUtc, 'integration-test-only-secret-with-at-least-32-bytes', () => asOf));
    const authorization = use('staff');
    const reservation = await db.reservation.create({ data: {
      apartmentId: other, area: 'sports_court', date: new Date('2030-01-01'), reservationCode: runId,
      startTime: '19:45', endTime: '20:15', fee: 0, numberOfPeople: 1, residentName: 'Resident',
    } });
    const delivery = await db.delivery.create({ data: {
      apartmentId: other, company: 'Post', trackingNumber: runId, recipientName: 'Resident', packageType: 'Box',
      receivedAt: date('01:00'), status: 'picked_up',
    } });
    try {
      expect(await nonUtc.$queryRaw`SELECT current_setting('TimeZone') AS zone`).toEqual([{ zone: 'America/Los_Angeles' }]);
      const upcoming = await api.get(base + '/reservations').set('Authorization', authorization)
        .query({ apartmentId: other, segment: 'upcoming', limit: 1 }).expect(200).expect('X-Has-More', 'false');
      const received = await api.get(base + '/deliveries').set('Authorization', authorization)
        .query({ apartmentId: other, segment: 'history', receivedSince: '2030-01-01T20:00:00-05:00' }).expect(200);
      expect.soft(ids(upcoming.body)).toEqual([reservation.id]);
      expect.soft(ids(received.body)).toEqual([delivery.id]);
    } finally {
      await nonUtc.$disconnect();
      await db.reservation.delete({ where: { id: reservation.id } });
      await db.delivery.delete({ where: { id: delivery.id } });
    }
  });

  it('uses the default facility time zone for reads before condo settings are configured', async () => {
    const authorization = use('staff');
    const settings = await db.condoSettings.delete({ where: { id: 1 } });
    const reservation = await db.reservation.create({ data: {
      apartmentId: other, area: 'gym', date: new Date('2030-01-01'), reservationCode: runId,
      startTime: '21:45', endTime: '22:15', fee: 0, numberOfPeople: 1, residentName: 'Resident',
    } });
    const delivery = await db.delivery.create({ data: {
      apartmentId: other, company: 'Post', trackingNumber: runId, recipientName: 'Resident', packageType: 'Box',
      receivedAt: date('02:59'),
    } });
    try {
      const summary = await dashboard.get(home).set('Authorization', authorization).query({ apartmentId: other });
      const upcoming = await dashboard.get(base + '/reservations').set('Authorization', authorization)
        .query({ apartmentId: other, segment: 'upcoming' });
      const received = await dashboard.get(base + '/deliveries').set('Authorization', authorization)
        .query({ apartmentId: other, receivedOn: '2030-01-01' });
      expect.soft(summary.status).toBe(200);
      expect.soft(upcoming.status).toBe(200);
      expect.soft(received.status).toBe(200);
      expect(summary.body).toMatchObject({ timeZone: 'America/Sao_Paulo', upcomingItems: [
        { id: reservation.id, date: date('00:45').toISOString() },
      ] });
      expect(ids(upcoming.body)).toEqual([reservation.id]);
      expect(ids(received.body)).toEqual([delivery.id]);
    } finally {
      await db.condoSettings.create({ data: settings });
      await db.reservation.delete({ where: { id: reservation.id } });
      await db.delivery.delete({ where: { id: delivery.id } });
    }
  });

  it('filters before paging with fixed tie-breakers and retains bare legacy feeds', async () => {
    const [first, second] = [randomUUID(), randomUUID()].sort();
    const doc = { category: 'rules', date: asOf, fileType: 'PDF', fileSize: 50 } as const;
    const excluded = randomUUID();
    await db.document.createMany({ data: [
      { ...doc, id: first, title: runId + '% first' },
      { ...doc, id: second, title: runId + '% second' },
      { ...doc, id: excluded, title: runId + ' not a literal match', date: date('02:00') },
    ] });
    const announcements = await db.announcement.createManyAndReturn({ data: [
      { title: 'Earlier', body: 'Notice', category: 'community', createdAt: asOf },
      { title: 'Recent', body: 'Notice', category: 'community', createdAt: date('02:00') },
    ] });
    const post = { title: 'Test', body: 'Post', category: 'general', authorName: 'Resident', authorApartment: '3' } as const;
    const [olderPost, newerPost] = await db.communityPost.createManyAndReturn({ data: [
      { ...post, apartmentId: own, createdAt: asOf },
      { ...post, apartmentId: own, createdAt: date('01:10') },
      { ...post, apartmentId: other, createdAt: date('02:00') },
      { ...post, apartmentId: own, category: 'for_sale', createdAt: date('02:00') },
    ] });
    try {
      const documents = base + '/documents';
      const query = { q: runId + '%', category: 'rules', limit: 1 };
      const firstPage = await dashboard.get(documents).set('Authorization', resident).query(query)
        .expect(200).expect('X-Has-More', 'true').expect('X-Next-Offset', '1');
      const lastPage = await dashboard.get(documents).set('Authorization', resident).query({ ...query, offset: 1 })
        .expect(200).expect('X-Has-More', 'false');
      expect(lastPage.headers['x-next-offset']).toBeUndefined();
      expect(ids(firstPage.body)).toEqual([first]);
      expect(ids(lastPage.body)).toEqual([second]);
      const legacy = await dashboard.get(documents).set('Authorization', resident).expect(200);
      expect(Array.isArray(legacy.body)).toBe(true);
      expect(ids(legacy.body)).toEqual(ids(legacy.body).sort());
      const path = base + '/announcements';
      await dashboard.put(path + '/' + announcements[1].id + '/read').set('Authorization', resident).expect(204);
      const list = (authorization: string) => dashboard.get(path).set('Authorization', authorization)
        .query({ category: 'community', unread: 'true', limit: 1 }).expect(200);
      expect(ids((await list(resident)).body)).toEqual([announcements[0].id]);
      expect(ids((await list(use('staff'))).body)).toEqual([announcements[1].id]);
      const community = await dashboard.get(base + '/community-posts').set('Authorization', resident)
        .query({ category: 'general', order: 'newest' }).expect(200);
      expect(ids(community.body)).toEqual([newerPost.id, olderPost.id]);
      await dashboard.get(notifications).set('Authorization', resident).query({ unread: 'yes' }).expect(400);
    } finally {
      await db.announcement.deleteMany({ where: { id: { in: ids(announcements) } } });
      await db.document.deleteMany({ where: { id: { in: [first, second, excluded] } } });
    }
  });
});
