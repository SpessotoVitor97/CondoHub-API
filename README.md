# CondoHub-API
Standalone Node/TypeScript and PostgreSQL REST API for the CondoHub iOS app and future staff and administrator web apps. It uses Express, Prisma, and Zod.

## Run locally

Requires Docker with Compose v2. No registered domain is needed.

```sh
docker compose up --build -d --wait
curl -fsS http://localhost:8080/health
```

The API binds only to loopback on port 8080, with PostgreSQL on the private Compose network. Startup applies migrations and seeds demo data. This setup is for local development only; don't expose it to the internet or use the demo data or credentials in deployment. Stop with `docker compose down`; add `-v` only when you intend to delete the local database.

| Demo account | Role |
| --- | --- |
| `resident@condohub.example` | Resident, assigned to apartment A/304 |
| `staff@condohub.example` | Staff |
| `admin@condohub.example` | Administrator |

The default password for these **local-only demo accounts** is `CondoHubLocal123`. To customize before the first run, copy `.env.example` to `.env` and set `DEMO_PASSWORD`. Seeding does not reset existing accounts or overwrite community data. Without a supplied `JWT_SECRET`, Compose generates a fresh local signing secret at startup, invalidating tokens when the API restarts.

```sh
curl -fsS http://localhost:8080/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"resident@condohub.example","password":"CondoHubLocal123"}'
curl -fsS 'http://localhost:8080/api/v1/visitors?view=ios' \
  -H "Authorization: Bearer $TOKEN"
```

Set `TOKEN` to the login response's `accessToken`. Bearer tokens expire after one hour. Accounts are provisioned by administrators; there is no public signup. Outside Compose, export `DATABASE_URL` and a random `JWT_SECRET` of at least 32 bytes before running `npm ci`, `npm run db:migrate`, and `npm run dev` with Node 24. Run `npm run db:seed` separately with `DEMO_PASSWORD` only against a development database.

Outside Compose, the server binds to `127.0.0.1:8080` by default; set `HOST` and `PORT` to override it. Compose sets `HOST=0.0.0.0` inside the container but still publishes the port only on the host's loopback interface.

## Endpoints

Except `GET /health`, every path starts with `/api/v1`. Only health and login are public. Collection responses are bare JSON arrays and accept `limit` (default 50, max 100) and `offset`; unit-scoped collections also accept an `apartmentId` filter. CRUD means `GET/POST /collection` and `GET/PATCH/DELETE /collection/:id`. Staff and administrators supply an `apartmentId` for unit-scoped writes; resident writes infer it from the authenticated account and reject explicit overrides. A resident requesting another unit's record gets 404.

| Path | Methods | Access |
| --- | --- | --- |
| `/health` | GET | Public; checks the database connection |
| `/auth/login` | POST | Public; accepts `email` and `password` |
| `/users/me` | GET, PATCH | Own profile; name, phone, avatar, Face ID flag editable |
| `/users` | CRUD | Administrator only |
| `/apartments` | CRUD | Administrator writes; staff read all; residents read their own only |
| `/apartments/search` | GET | Staff/administrators only; lists apartments or searches by building, unit number, or resident name |
| `/household-members`, `/pets`, `/vehicles` | CRUD | Staff/administrators or residents of the record's unit |
| `/visitors` | CRUD | Staff/administrators manage; residents create, edit guest details, cancel, or delete in their own unit |
| `/deliveries` | CRUD | Staff/administrators manage; residents read their own unit. Only staff can set `status: "picked_up"` or a pickup timestamp. |
| `/payments` | CRUD | Staff/administrators manage payment records; residents can only read their own unit's records |
| `/reservations`, `/maintenance` | CRUD | Staff/administrators manage; residents read/create/cancel in their unit and may edit maintenance request content |
| `/reservations/availability` | GET | Any authenticated role; returns anonymized booked times across apartments for an amenity and date |
| `/announcements`, `/documents` | CRUD | Staff/administrators manage; all authenticated accounts can read |
| `/announcements/:id/read` | PUT | Mark read for the authenticated user |
| `/notifications` | CRUD | Staff/administrators manage; residents read and change `isRead` for their unit |
| `/community-posts` | CRUD | Staff/administrators manage; residents read, create and report in their unit |
| `/messages` | CRUD | Staff/administrators manage; residents read and send in their unit |
| `/condo/settings` | GET, PUT | Administrators read and update the condo name and time zone; residents can only GET `{ "timeZone": "America/Sao_Paulo" }` |

The API uses camelCase fields, UUID strings, snake_case enum values, and ISO-8601 timestamps. Reservations use `date` as `YYYY-MM-DD` and `startTime`/`endTime` as `HH:mm` in the facility's local time. Payment amounts and reservation fees are stored as decimals and returned as JSON numbers.

- Search apartments with `GET /api/v1/apartments/search?q=marina`. The optional `q` is a case-insensitive substring; omit it to list apartments with `limit` and `offset`.
- Check amenity availability with `GET /api/v1/reservations/availability?area=pool&date=2030-01-15`. Use the amenity enum value and a `YYYY-MM-DD` date. The iOS client decodes the bare array of distinct `{ "startTime": "09:00", "endTime": "10:00" }` intervals: times are local to the facility (`HH:mm`), sorted, and drawn from pending and confirmed reservations across apartments. No reservation, apartment, or resident identifiers are returned. This is a read-only snapshot, not a booking hold.
- Staff choose an apartment per action: pass `apartmentId` in a unit-scoped create body or as a list filter. Item actions target the record ID; the API never stores a selected apartment for staff.
- This API does not provide a payment-provider initiation or checkout endpoint. Residents cannot pay by modifying a payment record.

### iOS compatibility

The current iOS app reads local JSON bundles; it does not define an HTTP base URL or route contract. To use its existing decoders, point a network data source at `/api/v1/{users,visitors,deliveries,payments,reservations,maintenance}?view=ios` (account lists are administrator-only; residents use `/users/me?view=ios`). The default view and write bodies use model fields. PINs and passwords are never serialized; PIN and biometric unlocking stay device-local. API roles are `resident`, `staff`, and `administrator` in both views. The compatibility view uses an empty string for an unassigned account's required `apartmentId`, which the current iOS mapper does not represent faithfully.

The legacy delivery DTO collapses the four delivery states to `pending` or `delivered`. Maintenance and reservation responses also provide legacy aliases, but older iOS mappings cannot round-trip every domain enum (e.g. `air_conditioning` and `bbq_area`); the default view preserves them. The API stores payment records, attachment URLs, and notification records; it does not move money, upload files, or send push notifications.

## Verify

Run the checks against a separate real PostgreSQL database:

```sh
docker compose --profile test up -d --wait test-db
docker compose --profile test run --rm --build --no-deps \
  -e DATABASE_URL=postgresql://condohub:condohub_local@test-db:5432/condohub_test \
  api sh -ec 'npm run lint && npm run typecheck && npm run build && npm run db:migrate && npm test'
```

GitHub Actions runs one Ubuntu job with a PostgreSQL service on pull requests and pushes to `main`. Integration tests require a database name ending in `_test`.
