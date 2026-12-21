import { connectDatabase } from './db';
import { z } from 'zod';
import { createApp } from './app';

const env = z.object({
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
}).parse(process.env);

const db = connectDatabase(env.DATABASE_URL);
const app = createApp(db, env.JWT_SECRET);
const server = app.listen(env.PORT, env.HOST, () => console.log('CondoHub API listening on ' + env.HOST + ':' + env.PORT));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => server.close(() => void db.$disconnect()));
}
