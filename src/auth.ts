import { randomBytes } from 'node:crypto';
import { PrismaClient, User } from './generated/prisma/client';
import bcrypt from 'bcrypt';
import { NextFunction, Request, Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { email, HttpError, password, uuid } from './http';

export type Principal = Pick<User, 'id' | 'name' | 'role' | 'apartmentId'>;

declare module 'express-serve-static-core' {
  interface Request {
    principal?: Principal;
  }
}

const claims = z.object({ sub: uuid, passwordVersion: z.number().int().nonnegative().default(0) });
const issuer = 'condohub-api';
const audience = 'condohub-clients';
const loginBody = z.object({ email, password }).strict();

export function principal(req: Request): Principal {
  if (!req.principal) throw new HttpError(401, 'Authentication required');
  return req.principal;
}

export function publicUser(user: User) {
  const { id, name, email, phone, role, avatar, apartmentId, isVerified, isFaceIDEnabled } = user;
  return { id, name, email, phone, role, avatar, apartmentId, isVerified, isFaceIDEnabled };
}

export function iosUser(user: ReturnType<typeof publicUser>) {
  return { ...user, apartmentId: user.apartmentId ?? '', profilePicture: user.avatar };
}

export function createAuth(db: PrismaClient, secret: string) {
  if (Buffer.byteLength(secret) < 32) throw new Error('JWT_SECRET must contain at least 32 bytes');
  const dummyHash = bcrypt.hashSync(randomBytes(32).toString('hex'), 12);
  const routes = Router();

  const limitLogin = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many login attempts' } });
  routes.post('/login', limitLogin, async (req, res) => {
    const input = loginBody.parse(req.body);
    const user = await db.user.findUnique({ where: { email: input.email } });
    const valid = await bcrypt.compare(input.password, user?.passwordHash ?? dummyHash);
    if (!user || !valid) throw new HttpError(401, 'Invalid credentials');
    const accessToken = jwt.sign({ passwordVersion: user.passwordVersion }, secret, {
      algorithm: 'HS256', subject: user.id, issuer, audience, expiresIn: '1h',
    });
    res.set('Cache-Control', 'no-store').json({ accessToken, tokenType: 'Bearer', expiresIn: 3600, user: publicUser(user) });
  });

  async function requireAuth(req: Request, _res: Response, next: NextFunction) {
    const header = req.get('authorization');
    const token = header?.match(/^Bearer ([^ ]+)$/i)?.[1];
    if (!token) throw new HttpError(401, 'Authentication required');

    let verified: z.infer<typeof claims>;
    try {
      verified = claims.parse(jwt.verify(token, secret, { algorithms: ['HS256'], issuer, audience }));
    } catch {
      throw new HttpError(401, 'Invalid or expired token');
    }

    const user = await db.user.findUnique({
      where: { id: verified.sub, passwordVersion: verified.passwordVersion },
      select: { id: true, name: true, apartmentId: true, role: true },
    });
    if (!user) throw new HttpError(401, 'Invalid or expired token');
    req.principal = user;
    next();
  }

  return { routes, requireAuth };
}
