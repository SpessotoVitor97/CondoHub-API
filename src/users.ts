import { PrismaClient, Role } from './generated/prisma/client';
import bcrypt from 'bcrypt';
import { Router } from 'express';
import { z } from 'zod';
import { iosUser, principal, publicUser } from './auth';
import { email, HttpError, link, password, text, uuid } from './http';

const createUser = z.object({
  email,
  password,
  name: text,
  phone: text,
  apartmentId: uuid.nullable().optional(),
  role: z.nativeEnum(Role).optional(),
  avatar: link.nullable().optional(),
  isFaceIDEnabled: z.boolean().optional(),
  isVerified: z.boolean().optional(),
}).strict();
const updateUser = createUser.partial();
const profile = updateUser.pick({ name: true, phone: true, avatar: true, isFaceIDEnabled: true });
const views = z.object({ view: z.enum(['model', 'ios']).default('model') });
const page = views.extend({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
}).strict();

export function userRoutes(db: PrismaClient) {
  const router = Router();

  router.get('/users/me', async (req, res) => {
    const { view } = views.strict().parse(req.query);
    const user = publicUser(await db.user.findUniqueOrThrow({ where: { id: principal(req).id } }));
    res.json(view === 'ios' ? iosUser(user) : user);
  });
  router.patch('/users/me', async (req, res) => {
    const data = profile.parse(req.body);
    if (!Object.keys(data).length) throw new HttpError(400, 'At least one field is required');
    res.json(publicUser(await db.user.update({ where: { id: principal(req).id }, data })));
  });

  router.use('/users', (req, _res, next) => {
    if (principal(req).role !== Role.administrator) throw new HttpError(403, 'Administrator role required');
    next();
  });

  router.get('/users', async (req, res) => {
    const { view, limit, offset } = page.parse(req.query);
    const users = (await db.user.findMany({ take: limit, skip: offset, orderBy: { id: 'asc' } })).map(publicUser);
    res.json(view === 'ios' ? users.map(iosUser) : users);
  });

  router.get('/users/:id', async (req, res) => {
    const { view } = views.strict().parse(req.query);
    const user = publicUser(await db.user.findUniqueOrThrow({ where: { id: uuid.parse(req.params.id) } }));
    res.json(view === 'ios' ? iosUser(user) : user);
  });

  router.post('/users', async (req, res) => {
    const { password, ...data } = createUser.parse(req.body);
    if ((data.role ?? Role.resident) === Role.resident && !data.apartmentId) {
      throw new HttpError(400, 'Residents require an apartment');
    }
    const passwordHash = await bcrypt.hash(password, 12);
    const user = publicUser(await db.user.create({ data: { ...data, passwordHash } }));
    res.location('/api/v1/users/' + user.id).status(201).json(user);
  });

  router.patch('/users/:id', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { password, ...data } = updateUser.parse(req.body);
    if (!password && !Object.keys(data).length) throw new HttpError(400, 'At least one field is required');
    if (id === principal(req).id && data.role && data.role !== Role.administrator) {
      throw new HttpError(403, 'Cannot change your own administrator role');
    }
    const credentials = password ? { passwordHash: await bcrypt.hash(password, 12), passwordVersion: { increment: 1 } } : {};
    res.json(publicUser(await db.user.update({ where: { id }, data: { ...data, ...credentials } })));
  });

  router.delete('/users/:id', async (req, res) => {
    const id = uuid.parse(req.params.id);
    if (id === principal(req).id) throw new HttpError(403, 'Cannot delete your own administrator account');
    await db.user.delete({ where: { id } });
    res.sendStatus(204);
  });

  return router;
}
