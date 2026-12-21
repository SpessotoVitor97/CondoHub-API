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
const api = request(createApp(db, 'integration-test-only-secret-with-at-least-32-bytes'));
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
  await db.$disconnect();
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
      name: 'Guest', phone: '1234567', arrivalDate: '2030-01-01T15:00:00Z', expirationDate: '2030-01-01T18:00:00Z',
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
    ['maintenance', { category: 'common_area', title: 'Gate', requestDescription: 'Gate jammed', priority: 'high', requesterName: 'Marina' }],
    ['reservations', { area: 'party_room', date: '2030-01-01', startTime: '15:00', endTime: '17:00', reservationCode: 'P100', fee: 150, numberOfPeople: 5, residentName: 'Marina' }],
    ['household-members', { name: 'Lucas', relationship: 'Sibling' }],
    ['pets', { name: 'Pipoca', species: 'Dog' }],
    ['vehicles', { licensePlate: 'ABC123', model: 'Hatch', color: 'Blue' }],
    ['notifications', { title: 'Package', body: 'Arrived', type: 'delivery' }],
    ['community-posts', { title: 'Swap', body: 'Trade books?', category: 'for_sale', authorName: 'Marina', authorApartment: '1' }],
    ['messages', { text: 'Welcome' }],
    ['documents', { title: 'Rules', category: 'rules', fileType: 'PDF', fileSize: 100 }],
  ] as const;

  it.each(fixtures)('creates, lists, reads, updates and deletes %s', async (collection, fixture) => {
    const path = base + '/' + collection;
    const body = collection === 'documents' ? fixture : { ...fixture, apartmentId: apartments[0] };
    const created = await api.post(path).set('Authorization', use('staff')).send(body).expect(201);
    expect(created.body).toMatchObject(fixture);
    const item = path + '/' + created.body.id;
    const detail = await api.get(item + '?view=ios').set('Authorization', use('resident')).expect(200);
    const iosExpected: Record<string, object> = {
      deliveries: { carrier: 'Correios', deliveryDate: now, status: 'pending' },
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
