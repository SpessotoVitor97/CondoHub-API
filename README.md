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
| `/visitor-policy` | GET | Any authenticated role; allowed visit durations |
| `/deliveries` | CRUD | Staff/administrators manage; residents read their own unit. Only staff can set `status: "picked_up"` or a pickup timestamp. |
| `/payments` | CRUD | Staff/administrators manage payment records; residents can only read their own unit's records |
| `/payments/:id/pay` | POST | **Mock only.** Residents simulate payment of a pending or overdue record for their own apartment. |
| `/reservations`, `/maintenance` | CRUD | Staff/administrators manage; residents read/create/cancel in their unit and may edit maintenance request content |
| `/reservation-areas` | GET | Any authenticated role; shared catalog with local opening windows, capacity, price, default party size, and booking options |
| `/reservations/availability` | GET | Any authenticated role; returns anonymized booked times across apartments for an amenity and date |
| `/announcements`, `/documents` | CRUD | Staff/administrators manage; all authenticated accounts can read |
| `/announcements/:id/read` | PUT | Mark read for the authenticated user |
| `/notifications` | CRUD | Staff/administrators manage; residents read and change `isRead` for their unit |
| `/home/summary`, `/payments/summary`, `/notifications/summary` | GET | Residents: their unit. Staff/administrators: pass a selected `apartmentId` per request. |
| `/community-posts` | CRUD | Staff/administrators manage, including posts without an apartment; residents read, create and report in their unit only |
| `/messages` | CRUD | Staff/administrators manage; residents read and send in their unit |
| `/condo/settings` | GET, PUT | Administrators read and update the condo name and time zone; staff and residents can only GET `{ "timeZone": "America/Sao_Paulo" }` |

The API uses camelCase fields, UUID strings, snake_case enum values, and ISO-8601 timestamps. Reservations use `date` as `YYYY-MM-DD` and `startTime`/`endTime` as `HH:mm` in the facility's local time. Payment amounts and reservation fees are stored as decimals and returned as JSON numbers.

- Search apartments with `GET /api/v1/apartments/search?q=marina`. The optional `q` is a case-insensitive substring; omit it to list apartments with `limit` and `offset`.
- Staff choose an apartment per action: pass `apartmentId` in a unit-scoped create body or as a list filter. Item actions target the record ID; the API never stores a selected apartment for staff.
- Resource lists and apartment search expose `X-Has-More` and, when another page is available within the supported offset range, `X-Next-Offset`. Response bodies remain bare arrays.

### Mock payment checkout

This is a development simulation, not a payment provider. It makes no external calls, accepts no card or banking details, and never charges or moves money. Residents still cannot create, edit, or delete payment records directly.

- Send `POST /api/v1/payments/:id/pay` with `{ "paymentMethod": "pix" }`. The supported methods are `pix`, `credit_card`, and `bank_slip`; all three simulate success by default.
- An approved checkout returns `200` with the usual payment fields, `status: "paid"`, the server's `paidDate`, `mock: true`, and a `mockTransactionId`. The server stores the authenticated actor. Retrying an already successful checkout returns the original transaction, method and paid time, including during concurrent retries.
- Send `"mockOutcome": "declined"` alongside the method to simulate a decline. It returns `402 MOCK_PAYMENT_DECLINED` with `mock: true` and leaves the record unchanged. A record that is cancelled or was paid outside mock checkout returns `409 PAYMENT_NOT_PAYABLE`; a missing or out-of-unit record returns `404 PAYMENT_NOT_FOUND`.

### Reservation contract

- `GET /api/v1/reservation-areas` returns the shared facility catalog: `id`, `label`, `openingWindows` (daily `{ opensAt, closesAt }` in local `HH:mm`), `capacity`, `feeMinor` (centavos), `currency` (`BRL`), `slotMinutes` (30-minute picker guidance, not a validation rule), `bookable`, and `defaultPartySize` (1).
- `GET /api/v1/reservations/availability?area=pool&date=2030-01-15` still returns the bare sorted array of anonymized `{ startTime, endTime }` intervals for pending and confirmed reservations across all apartments. Add `version=2` for `{ area, date, timeZone, asOf, openingWindows, bookedSlots }`; `date` and windows are condo-local, and `asOf` is an ISO-8601 instant. Availability is a snapshot, not a hold.
- Create with `area`, local `date` (`YYYY-MM-DD`), `startTime` and `endTime` (`HH:mm`), optional `numberOfPeople` and `notes`. Staff and administrators provide `apartmentId` per request and may provide a display `residentName` (otherwise the booking actor's name is used); residents use their own unit and name. All new reservations are pending. For compatibility with older clients, POST ignores any supplied `status`, `fee`, and `reservationCode` and returns the server-derived values. PATCH does not accept `fee` or `reservationCode`; changing area reprices the booking.
- A booking cannot start in the past or outside a window; end must be after start and may equal closing. Reservation reads and writes use the configured condo time zone or the seeded default, `America/Sao_Paulo`, if settings have not been created. Named zone aliases are resolved to their canonical zones so daylight-saving rules match between settings and reservations. Pending and confirmed reservations cannot overlap in the same area and day, even across apartments or concurrent writes; adjacent intervals are allowed. The server applies schedule and capacity checks on creation, rescheduling, party-size changes, and confirmation.
- Reads and writes return `startsAt` and `endsAt` as canonical ISO-8601 instants, `timeZone`, `status`, `fee` (major units), `feeMinor`, `currency`, `reservationCode` and `allowedActions` (status actions). PATCH with `{ "status": "cancelled" }` cancels a pending or confirmed reservation before it ends. Staff and administrators can also confirm a pending reservation that has not started, or complete a confirmed reservation. Cancelled and completed reservations cannot be reopened.
- List with `?segment=upcoming` for pending or confirmed with end after now, including ongoing bookings, in ascending actual start order. `?segment=history` is the complement in descending actual start order. Scope and pagination still apply; ties use ID order. Omit `segment` for the original ID order.
- Reservation validation uses `{ error, code }`. HTTP 400 codes include `RESERVATION_INVALID_REQUEST`, `RESERVATION_INVALID_AREA`, `RESERVATION_AREA_UNBOOKABLE`, `RESERVATION_INVALID_INTERVAL`, `RESERVATION_OUTSIDE_HOURS`, `RESERVATION_CAPACITY_EXCEEDED`, `RESERVATION_INVALID_LOCAL_TIME`, and `RESERVATION_START_IN_PAST`. HTTP 409 codes include `RESERVATION_OVERLAP` and `RESERVATION_INVALID_TRANSITION`.
- Deployment: the overlap migration uses PostgreSQL's `btree_gist` extension. If existing pending/confirmed rows overlap in the same area/day, the migration fails without rewriting them. Resolve those conflicts explicitly before deploying the migration.

### Visitor passes and write safety

- Create a visit with `arrivalDate` and `expirationDate` (ISO-8601 instants), at least ten phone digits, and a duration of 1, 2, 4, 8, 12, or 24 hours. Arrival must not be in the past. The server ignores legacy `accessCode` and initial `status`, issues a new code, and creates the visit as `pending`. Use the returned `accessCode` for display/share and `accessPass.qrPayload` for QR rendering. There is no public code lookup or scanner endpoint. The pass includes `validFrom`, `validUntil`, and `isValid`; only pending/active issued passes within the window are valid. Legacy codes remain readable but do not get QR payloads.
- Visitor responses include caller-specific `allowedActions`. Pending/active, unexpired visits can be cancelled; staff/administrators can activate pending visits during their window and complete active visits. Only future pending visits can be rescheduled. `GET /visitors?segment=upcoming|active|history` gives pending or future live visits, active visits in their window, or expired/cancelled/completed visits, respectively. Upcoming and active sort by arrival ascending, history descending. There is no per-unit quota.
- Community-post authors are taken from the signed-in account. The apartment label comes from the resident's own apartment or the selected `apartmentId` for staff/administrators. Legacy `authorName` and `authorApartment` are ignored. Staff/administrators may omit the apartment; those posts are visible only to staff/administrators and have an empty apartment label. Existing unit-scoped visibility is unchanged.
- Maintenance starts as `reported` with a server timestamp and the signed-in requester; only `reported` and `under_review` can be cancelled. Completed and cancelled requests cannot reopen. The server stamps completion; staff/administrators manage scheduling and other workflow updates. There is no per-unit quota.
- Deliveries use the server receipt time. A privileged caller may provide `recipientId` for a resident of the apartment or an unambiguous matching `recipientName`; the server selects the sole resident when there is only one. Only staff can pick up a `ready_for_pickup` delivery. The server records the pickup timestamp and preserves it on retry; device timestamps do not override it.
- Staff/administrators may PATCH a pending or overdue payment with `{ "status": "paid", "paymentMethod": "pix" }` (also `credit_card` or `bank_slip`). This records status locally without processing money. The API records the actor and timestamp internally; a retry with the same method keeps the original settlement. A recorded payment cannot be reversed, edited, or deleted through the API. Legacy client `paidDate` is ignored, and creating a record with `status: "paid"` starts it pending. Residents may only change payment status through mock checkout.
- Invalid window/field inputs return HTTP 400 (for example, `VISITOR_INVALID_DURATION`), and invalid transitions return HTTP 409 with a stable `code` (for example, `VISITOR_INVALID_TRANSITION`, `MAINTENANCE_INVALID_TRANSITION`, `DELIVERY_NOT_READY`, or `PAYMENT_ALREADY_RECORDED`).

### Home, totals, and filtered lists

Use `GET /home/summary` for the dashboard instead of downloading whole collections. It returns `apartmentId`, the server snapshot time `asOf`, the facility `timeZone`, `payments`, `unreadNotificationCount`, `unreadAnnouncementCount`, and `activeMaintenanceCount`. It also returns:

- `upcomingItems`: up to two nearest future pending/active visitors, two pending/confirmed reservations whose facility-local end time has not passed, and the earliest future scheduled time on an active maintenance request. The combined list is chronological. Each item has `id`, `kind` (`visitor`, `reservation`, or `maintenance`), `title`, and ISO-8601 `date`; reservations also include `area` for localized display.
- `pendingDeliveries`: up to two uncollected parcels, newest receipt first. `importantAnnouncement` is the newest Important announcement or `null`; `recentUnreadAnnouncements` contains up to three newest unread announcements. Announcement receipts are personal to the signed-in actor, even when staff switch apartments. Notification reads remain shared by the apartment.

`GET /payments/summary` returns `apartmentId`, `asOf`, `currency` (`BRL`), `outstandingTotalMinor` (integer centavos), `pendingCount`, `overdueCount`, and `paidCount`. Home's nested `payments` has the same totals and counts. The balance sums stored `pending` + `overdue` records; the API does not reclassify them based on the due date. Mock checkout approvals count as paid and do not contribute to the outstanding balance. `GET /notifications/summary` returns `apartmentId`, `asOf`, and `unreadCount`. Residents cannot request another unit's summary (403); staff and administrators must select an existing unit (400 if missing, 404 if unknown).

Opt in to these list queries with the existing `limit`, `offset`, and `view` parameters. Filters run before pagination. With no new query parameters, list ordering stays by ID and responses stay bare arrays.
Until condo settings are configured, Home and facility-local list filters use `America/Sao_Paulo`, matching the seeded facility time zone.

| Collection | New query parameters and order |
| --- | --- |
| `/visitors` | `segment=upcoming\|active\|history`. Active visits have active status and are within their validity window; upcoming is unexpired pending/active visits not in that active window; history is expired, completed, or cancelled. Earliest arrival first, newest first in history. |
| `/reservations` | `segment=upcoming\|history`. Pending/confirmed reservations with a facility-local end after now are upcoming; all others are history. Ordered by start, earliest first for upcoming and latest first for history. |
| `/maintenance` | `segment=active\|history`, `priority`. Active excludes completed/cancelled; newest created first. |
| `/deliveries` | `segment=pending\|history`, `receivedOn=YYYY-MM-DD` (facility-local), `receivedSince` (inclusive timestamp, or a UTC date). Pending means not picked up; history is picked up. Newest receipt first except history uses pickup time, falling back to receipt. |
| `/payments` | `segment=outstanding\|history`. Outstanding is pending/overdue, earliest due first. History is paid/cancelled, newest by paid date or, if missing, due date. |
| `/announcements` | `category`, `unread=true\|false`, `order=newest`. To fetch the highlight, use `category=important&limit=1`. |
| `/documents` | `category`, `q` (case-insensitive literal substring in title or category), `order=newest`. |
| `/notifications` | `type`, `unread=true\|false`, `order=newest`. |
| `/community-posts` | `category`, `order=newest`. Existing visibility is unchanged. |

Domain orders use ascending ID to break ties. Resource collections (not `/users`) and apartment search include `X-Has-More: true|false` and, when the next offset is within the supported range, `X-Next-Offset`. Clients can stop without requesting an empty page, including when the final page is full. Keep the same filters on subsequent requests. Offset pagination is not a snapshot across requests; changes to the underlying list can move items between pages.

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
