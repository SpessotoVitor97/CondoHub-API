import { PrismaClient, Role } from './generated/prisma/client';
import express, { ErrorRequestHandler } from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import { createAuth, principal } from './auth';
import { HttpError, text } from './http';
import { paymentCheckoutRoutes } from './payment-checkout';
import { handleDatabaseError, resourceRoutes } from './resources';
import { reservationRoutes } from './reservations';
import { normalizeNamedTimeZone } from './time-zone';
import { userRoutes } from './users';

const settings = z.object({
  name: text,
  timeZone: text.refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, 'Invalid time zone'),
}).strict();

export function createApp(db: PrismaClient, jwtSecret: string, now = () => new Date()) {
  const app = express();
  const auth = createAuth(db, jwtSecret);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '32kb' }));
  app.get('/health', async (_req, res) => {
    await db.$queryRaw`SELECT 1`;
    res.json({ status: 'ok' });
  });

  const api = express.Router();
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use('/auth', auth.routes);
  api.use(auth.requireAuth);
  api.get('/condo/settings', async (req, res) => {
    const { role } = principal(req);
    if (role !== Role.administrator && role !== Role.resident) throw new HttpError(403, 'Administrator or resident role required');
    const { name, timeZone: stored } = await db.condoSettings.findUniqueOrThrow({
      where: { id: 1 }, select: { name: true, timeZone: true },
    });
    const timeZone = normalizeNamedTimeZone(stored);
    res.json(role === Role.resident ? { timeZone } : { name, timeZone });
  });
  api.put('/condo/settings', async (req, res) => {
    if (principal(req).role !== Role.administrator) throw new HttpError(403, 'Administrator role required');
    const { name, timeZone: requested } = settings.parse(req.body);
    const timeZone = normalizeNamedTimeZone(requested);
    if (!/^[+-]/.test(timeZone)) {
      const [supported] = await db.$queryRaw<{ name: string }[]>`SELECT name FROM pg_timezone_names WHERE name = ${timeZone}`;
      if (!supported) throw new HttpError(400, 'Unsupported condo time zone', 'CONDO_UNSUPPORTED_TIME_ZONE');
    }
    const data = { name, timeZone };
    await db.condoSettings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
    res.json(data);
  });
  api.use(userRoutes(db), reservationRoutes(db, now), paymentCheckoutRoutes(db, now), resourceRoutes(db));
  app.use('/api/v1', api);
  app.use((_req, _res, next) => next(new HttpError(404, 'Route not found')));

  const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid request', details: error.issues.map(({ path, message }) => ({ path, message })) });
      return;
    }
    const known = error instanceof HttpError ? error : handleDatabaseError(error);
    if (known) {
      res.status(known.status).json({ error: known.message, code: known.code });
      return;
    }
    if (error && typeof error === 'object' && 'type' in error) {
      if (error.type === 'entity.parse.failed') {
        res.status(400).json({ error: 'Invalid JSON' });
        return;
      }
      if (error.type === 'entity.too.large') {
        res.status(413).json({ error: 'Request body is too large' });
        return;
      }
    }
    console.error(error instanceof Error ? error.name : 'Unexpected error');
    res.status(500).json({ error: 'Internal server error' });
  };
  app.use(handleError);
  return app;
}
