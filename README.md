# OR VIP ERP - Installation Manager System

A full-stack web application for scheduling and managing installation appointments (smart locks, smart home, CCTV, intercoms, ...): customers and installation sites, Sales bookings, technician assignment with **server-side double-booking prevention**, a colour-coded company calendar, reports, and a complete audit history.

Built with **Next.js 16 (App Router) · React 19 · TypeScript · Tailwind CSS 4 · Prisma 6 · PostgreSQL**.

| Dashboard | Calendar (week) |
|---|---|
| ![OR VIP dashboard](docs/or-vip/dash-light.png) | ![Calendar week view](docs/screenshots/calendar-week.png) |
| **Booking form with live technician availability** | **Dark theme (month view)** |
| ![New appointment](docs/screenshots/new-appointment.png) | ![Calendar month dark](docs/screenshots/calendar-month-dark.png) |

<p align="center"><img src="docs/screenshots/technician-mobile.png" alt="Technician view on a phone" width="260"></p>

---

## Contents

1. [Features](#features)
2. [Quick start (local development)](#quick-start-local-development)
3. [Demo accounts](#demo-accounts)
4. [Roles & permissions](#roles--permissions)
5. [How double-booking is prevented](#how-double-booking-is-prevented)
6. [Dates, times and timezones](#dates-times-and-timezones)
7. [Architecture](#architecture)
8. [Database](#database)
9. [Testing](#testing)
10. [Deployment](#deployment)
11. [Environment variables](#environment-variables)
12. [Branding](#branding)
13. [Notifications - what is and isn't included](#notifications---what-is-and-isnt-included)
14. [Performance](#performance)
15. [Known limitations](#known-limitations)
16. [Documentation](#documentation)

---

## Features

- **Authentication** with secure server-side sessions (random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie; only its SHA-256 hash is stored), bcrypt password hashing, database-backed login rate limiting, and one-time invitation / password-reset links.
- **Roles** - Admin, Sales, Technician, Accountant, Store keeper, Warehouse manager, Driver, Viewer - enforced on the server for every query and API call. Viewers get per-account permissions chosen by an Admin.
- **User management** (Admin): create, edit, activate/deactivate, assign roles and calendar colours, issue invitation and reset links. New active technicians appear in technician selection immediately; deactivated ones disappear from new assignments but stay on historical appointments.
- **Customers and installation sites**: repeat customers are found by name or phone while booking; one customer can have several sites and many appointments.
- **Appointments** with customer details, separate *apartment* and *floor* fields, access instructions, a saved map link and optional coordinates, product category / brand / model, description, required equipment, technician-visible notes, and **internal notes** that only authorised roles can see.
- **Multiple technicians per appointment** with **live availability** in the form and a **final, concurrency-safe conflict check** on the server (see below). Conflicts name the technician and the clashing appointment and time, and the form keeps everything you typed.
- **Persistent Sales colours**: every appointment remembers its original creator, and that person's colour is used in the calendar, lists, details and reports. The creator never changes on edits or technician reassignment.
- **Calendar**: day, week, month and agenda views; overlap-aware layout; Sales colour legend that doubles as a filter; technician and status filters; details panel; "now" line; refreshes every 30 seconds.
- **Dashboard**: today, upcoming, scheduled, completed, postponed, cancelled and **needs attention** (past end time but status not updated, no technician assigned, no map location) - all computed from the database and limited to what the user may see.
- **Search, filters, sorting and pagination** (ID, customer, phone, address, area, compound, brand/model, Sales employee, technician, date range, status, category) with CSV export of the filtered list.
- **Appointment details page** with a prominent **Open Location** button, click-to-call phone numbers, and a field-level **change history** (old → new values, who, when).
- **Configurable statuses** (rename, recolour, add; choose whether a status blocks technician time). Defaults: Scheduled, In Progress, Completed, Postponed/Rescheduled, Cancelled, Unable to Complete. Cancelled appointments free the technicians' time.
- **Reports**: appointments per day/month, by status, by Sales employee, by category, completed vs cancelled, technician workload (hours and jobs) - each exportable to CSV. Internal notes are never exported.
- **Audit log** (Admin): append-only record of sign-ins (successful, failed, blocked) and sign-outs, every protected change in every module, permission and role changes, and sensitive exports — with who, when, the request (IP, browser, method, path), field-level old and new values and the reason; filters by user, module, action, record and dates; CSV export; corrections are added as new entries. Database triggers block updates, deletes and truncation. See [docs/modules/AUDIT_LOG.md](docs/modules/AUDIT_LOG.md).
- **Individual permissions and data scopes** (Admin): per person and per module, a level (no access, view only, view + create, view + create + edit, full access, custom) or single actions, and which records (own, assigned, team, all); templates, copy from another person, reset to the role, teams, and the effective permissions with their source. Enforced on the server in every query; nobody can change their own access. See [docs/modules/PERMISSIONS.md](docs/modules/PERMISSIONS.md).
- **In-app notifications** for technicians when they are assigned, unassigned, or a job is rescheduled, updated or cancelled.
- **Photos and delivery proof**: Sales add before photos and deposit proofs; the assigned technician adds after photos (up to 20 per kind), the customer's on-screen signature and the transfer proof, and ticks the delivery checklist for locks or smart-home systems. Photos are shrunk in the browser (which also strips their location metadata) and served only through a permission-checked route; transfer and deposit proofs are visible only to people who see money and to the visit's technicians. Removing a file only hides it. An Admin can require the proof, and the installed serial number, before a technician marks a visit done.
- **Complaints and after-sales** (from Aura): complaints on a visit get Aura's number (`C2610-007`) and the warranty status; the head of installations (Admin) assigns them to a technician and links the maintenance visit, whose completion resolves them; Sales close or reopen them after calling the customer. Customer satisfaction ratings (1–5 stars and their words), quality grades by the head of installations, and maintenance reminder calls 6 and 12 months after an installation, each with a work list (**After-sales**) and a dashboard counter.
- **Field tracking** (from Aura): technicians check in with the phone's location when they reach the company, pick up the lock, call the customer, set off (with an estimated arrival), arrive, start, finish or report a problem, and leave. Check-ins far from the company (400 m) or the customer's pin (300 m), late arrivals and early departures are flagged; Sales and the Admins are told as it happens. A problem the customer caused adds the repeat-visit fee once. The **Live board** shows where every technician is (also for the office screen, through a Viewer account), **Attendance & points** scores each month with Aura's rule, and a scheduled call sends late alerts to the Admins.
- **Transport expenses and the company car** (from Aura): technicians and the driver record what they paid to reach a visit, with a receipt photo, and the Accountant pays each person's pending month in one go. Bookings can ask for the company car; the **Car route** page orders the day's car visits (the stops the head of installations ordered by hand first, then each period from the nearest stop), warns about more than 3 drops in a period or drops 20 km apart, and lets the new **Driver** role check in when leaving, dropping and picking up the teams, and coming back. The car is shown on the live board, and the booking form warns when the car is busy that period.
- **Booking helpers** (from Aura): a 10-minute **hold** on technicians while Sales confirms with the customer, a **suggested technician** (specialty, how full their day is, how close their neighbouring visit is), reading a **quotation link** from the company website into the customer, price and items (prices hidden from technicians), where the lock is, whether an electrician is needed, smart-home **site readiness**, Aura's area centres when a site has no pin, an inspection-only weekday warning, and **no booking in the past** except by an Admin. Reports show the busiest areas.
- **ERP upgrade (November 2026)**: automatic concurrency-safe SKUs and variant codes, product variants, optional or mandatory serial numbers, internal EAN-13 barcodes and product images; Excel import (preview, row and column errors, one transaction) and export; suppliers and stock documents linked to booked visits; sales invoices that post their stock issue, and sales analytics from confirmed sales only; clock-in / clock-out with a live-camera photo, configurable geofences and a daily attendance review; work evidence rules per kind of visit with video and a manager's review; violations, warnings and deductions with approval, cancellation and finance entries. See [Documentation](#documentation) and [docs/USER_GUIDE_AR.md](docs/USER_GUIDE_AR.md).
- **ERP inventory (phase 1)**: a product catalogue (Arabic and English names, SKU, barcode, categories, brands, units, costs, minimum stock, warranty, serial tracking), warehouses and technicians' vans with bins, numbered stock documents (goods receipt, issue, transfer, customer and supplier return, adjustment, opening balance) that are drafted, posted and corrected only by reversal, an immutable stock ledger with balances per location and moving average cost, physical stocktakes that freeze the warehouse and post one adjustment on approval, and a new **Warehouse manager** role. See [docs/INVENTORY.md](docs/INVENTORY.md).
- **Arabic first, with English**: the app opens in Arabic, right to left, and every page, form, validation message, notification, audit entry, CSV export and WhatsApp text can be switched to English (sidebar, sign-in page or profile). The choice is kept in a cookie and on the user's account.
- **Responsive UI** (phone, tablet, desktop) with light, dark and system themes, accessible focus states, empty/error states and toast feedback.

## Windows desktop launcher (one click)

On a Windows 10/11 office PC, run `scripts\windows\Setup OR VIP.cmd` once. It installs what is missing, prepares the database (never deleting data) and puts an **OR VIP** icon on the desktop; from then on, double-clicking the icon starts Docker Desktop, the database and the application and opens OR VIP in the browser. See [docs/OR_VIP_WINDOWS_LAUNCHER.md](docs/OR_VIP_WINDOWS_LAUNCHER.md).

## Quick start (local development)

**Prerequisites:** Node.js 20.9+ (22 recommended, see `.nvmrc`) and PostgreSQL 14+ with the standard `contrib` extensions (`btree_gist` and `pg_trgm`; included in the official Docker image, most distributions and managed providers).

```bash
# 1. Install dependencies
npm install

# 2. Start PostgreSQL (or use your own server - see below). Choose your own development password:
#    docker-compose.yml contains none, and a new database is not created without one.
IMS_DB_ADMIN_PASSWORD='choose-a-dev-password' docker compose up -d   # installation_manager and installation_manager_test on 127.0.0.1:5433

# 3. Configure environment
cp .env.example .env          # then edit the values; for the compose database use your password:
#   DATABASE_URL="postgresql://ims:choose-a-dev-password@localhost:5433/installation_manager?schema=public"
#   TEST_DATABASE_URL="postgresql://ims:choose-a-dev-password@localhost:5433/installation_manager_test?schema=public"
# The compose database listens on 127.0.0.1:5433 only, so it can run next to another PostgreSQL on 5432;
# set IMS_DB_PORT to use another port (and the same port in .env). In this Docker setup "ims" is the
# container's PostgreSQL SUPERUSER, and development uses it for both DATABASE_URL and
# TEST_DATABASE_URL (two separate databases). That is acceptable only for this throwaway local
# container; the Windows launcher's installations connect as the restricted role "ims_app" instead
# (docs/OR_VIP_WINDOWS_LAUNCHER.md, "Database access"), and your own PostgreSQL uses two roles (below).

# 4. Create the schema and load demo data
npm run db:migrate
npm run db:seed

# 5. Run
npm run dev                   # http://localhost:3000
# On Windows PowerShell, run npm as npm.cmd if scripts are blocked (npm.cmd run dev).
```

Using your own PostgreSQL instead of Docker (run as a superuser, once):

```sql
-- The development role: owns the development database (npm run dev, DATABASE_URL). No CREATEROLE.
CREATE ROLE ims WITH LOGIN PASSWORD 'choose-a-password' CREATEDB;
CREATE DATABASE installation_manager OWNER ims;
REVOKE ALL ON DATABASE installation_manager FROM PUBLIC;

-- A separate role for the test suite only (TEST_DATABASE_URL). PostgreSQL 16 or later.
CREATE ROLE ims_test WITH LOGIN PASSWORD 'choose-another-password' CREATEROLE;
CREATE DATABASE installation_manager_test OWNER ims_test;
REVOKE ALL ON DATABASE installation_manager_test FROM PUBLIC;
```

and in `.env`:

```bash
DATABASE_URL="postgresql://ims:choose-a-password@localhost:5432/installation_manager?schema=public"
TEST_DATABASE_URL="postgresql://ims_test:choose-another-password@localhost:5432/installation_manager_test?schema=public"
```

Neither role is a superuser. `ims` needs `CREATEDB` only for `prisma migrate dev` (which uses a temporary shadow database while you develop schema changes); `npm run db:migrate` (`prisma migrate deploy`) does not need it. `ims_test` needs `CREATEROLE` only because the database-permission tests (`tests/integration/db-runtime-*.test.ts`) create a short-lived restricted role, check what it can and cannot do, and drop it again. Keep the two apart: the application and `npm run dev` never use `ims_test`, and `ims` cannot create roles. Since PostgreSQL 16, `CREATEROLE` only lets `ims_test` manage the roles it creates itself; before 16 it lets a role give itself built-in roles such as `pg_execute_server_program`, which is as powerful as a superuser, so the tests refuse a non-superuser `CREATEROLE` role on PostgreSQL 14 or 15 (use 16+, or a superuser on a disposable server). Both URLs must name different databases.

**Test database safety.** Before anything touches the database (migrations, wiping, roles), the tests check `TEST_DATABASE_URL` (`tests/test-database-guard.ts`): the database must be exactly `installation_manager_test`; the host must be this computer (`localhost`, `127.x.x.x`, `::1` or a local socket); and it must not be the `DATABASE_URL` database. A test server on another host is refused unless you set `IMS_ALLOW_REMOTE_TEST_DATABASE=true` (only for a disposable server; every run then prints a notice; CI and the setups above never set it). If the role lacks what they need, they fail with a message saying so; they are never skipped. The application itself never needs `CREATEDB` or `CREATEROLE`.

Useful scripts:

| Command | What it does |
|---|---|
| `npm run dev` | Development server |
| `npm run build` / `npm start` | Production build / server |
| `npm run lint` · `npm run typecheck` | ESLint · TypeScript |
| `npm test` | Unit + integration tests (uses `TEST_DATABASE_URL`) |
| `npm run test:e2e` | Playwright browser tests (needs a seeded database) |
| `npm run db:migrate` | Apply migrations (`prisma migrate deploy`) |
| `npm run db:migrate:dev` | Create a new migration while developing |
| `npm run db:seed` | Demo data (only on an empty database; `SEED_FORCE=1` wipes and reseeds - never in production) |
| `npm run db:reset` | Drop, re-migrate and reseed the development database |
| `npm run create-admin` | Create the first Admin in a fresh production database |
| `npm run reset-admin-password` | Recover `admin@example.com`: `-- --check` shows its state (active, locked out); without it, sets a new password for that account only (see below) |
| `npx tsx scripts/perf/…` | Performance measurements: large test data set, response times and SQL counts, browser timings, load test (see [docs/PERFORMANCE.md](docs/PERFORMANCE.md)) |

## Demo accounts

Created by `npm run db:seed`. Password for all of them: **`ChangeMe123!`** (or `SEED_PASSWORD`).

| Role | Email | Notes |
|---|---|---|
| Admin | `admin@example.com` | everything |
| Sales | `sara.sales@example.com`, `omar.sales@example.com`, `mona.sales@example.com` | each has a calendar colour |
| Technician | `karim.tech@example.com`, `youssef.tech@example.com`, `ahmed.tech@example.com`, `mostafa.tech@example.com` | sees only their assignments |
| Technician (inactive) | `hany.tech@example.com` | cannot sign in; kept on past appointments |
| Accountant | `nadia.accounts@example.com` | finance statement and cash hand-over; read-only bookings |
| Store keeper | `store@example.com` | stock by serial number, custody, models and warranty; receives, issues, transfers and counts warehouse stock |
| Warehouse manager | `warehouse@example.com` | products, warehouses and vans, all stock documents, approves stocktakes and adjustments, stock value |
| Driver | `driver@example.com` | the company car's route and visits; check-ins when dropping and picking up teams |
| Viewer | `viewer@example.com` | appointments, address/map and reports, read-only |

The seed creates ~100 non-overlapping appointments from three weeks ago to three weeks ahead (in `Africa/Cairo`), with prices, deposits, collections, cash custody and serial-numbered stock (some installed with warranty), plus a small ERP inventory: five products, the main store (bins A-01, A-02), Karim's van, a posted opening balance and a posted transfer. It only runs on an empty database, so a database seeded before the Accountant, Store keeper and Driver roles existed has none of those accounts: an Admin can create them under Users. **Never run the seed against production.**

### Cannot sign in?

- **The sign-in page just comes back, with no error.** Open the app at `http://localhost:<port>`.
  - In development (`npm run dev`), Next.js runs the page's scripts only for `localhost`. A page opened by the machine's network address or name cannot sign in; it now says so. To use such an address, list it in `ALLOWED_DEV_ORIGINS` (e.g. `ALLOWED_DEV_ORIGINS="192.168.1.20"`) and restart.
  - In a production build, the session cookie is marked `Secure` only when the browser came over HTTPS. Plain http at any address works.
- **"Invalid email or password."** For the demo accounts the password is `ChangeMe123!`, or the `SEED_PASSWORD` that was set when the database was seeded.
- **"Too many sign-in attempts."** Five wrong passwords lock that account for 15 minutes, and 30 failures from one address lock that address.
- **Recover `admin@example.com` without touching anything else:**
  ```bash
  npm run reset-admin-password -- --check      # read-only: exists? active? locked out? which database?
  npm run reset-admin-password                 # asks for the new password twice, hidden
  npm run reset-admin-password -- --activate   # also switches the account back on if it was deactivated
  ```
  - On Windows PowerShell use `npm.cmd`.
  - The reset changes only that account's password. It also clears its failed sign-ins, signs it out everywhere and records the reset in the audit log.
  - It never creates or deletes users and never changes a role.
  - Do **not** reseed (`SEED_FORCE=1` wipes all data).

## Roles & permissions

Permissions are defined once in [`src/lib/permissions.ts`](src/lib/permissions.ts) and enforced on the server in every service function ([`src/server/access.ts`](src/server/access.ts)). The UI only hides what the server would refuse anyway.

| Capability | Admin | Sales | Technician | Accountant | Store keeper | Viewer |
|---|:-:|:-:|:-:|:-:|:-:|:-:|
| See appointments | all | all | **assigned only** | all | all | if granted |
| Create / edit / reschedule / assign / change status / cancel | ✓ | ✓¹ | - | - | - | - |
| Record the visit outcome (started / done / unable / needs another visit) with a report, the amount collected and the serials installed | ✓ | ✓¹ | assigned only | - | - | - |
| Day plan: one WhatsApp message per technician, customer reminders | ✓ | ✓ | - | - | - | - |
| Prices, deposits and payment details | ✓ | ✓ | amount to collect only | ✓ | - | - |
| Finance statement, cash with technicians, finance CSV | ✓ | - | - | ✓ | - | - |
| Confirm cash handed over by a technician | ✓ | - | - | ✓ | - | - |
| Stock by serial number | ✓ | - | own custody | ✓ | ✓ | - |
| Goods in, hand to / take back from technicians, returned / faulty, models & warranty | ✓ | - | - | - | ✓ | - |
| Leave: ask for / withdraw own leave | - | - | ✓ | - | - | - |
| Leave: approve, reject, record, cancel for any technician | ✓ | - | - | - | - | - |
| Customer phone numbers | ✓ | ✓ | ✓² | ✓ | - | if granted |
| Address, apartment, floor, map link | ✓ | ✓ | ✓ | - | - | if granted |
| Internal notes | ✓ | ✓ | - | - | - | if granted |
| Appointment history | ✓ | ✓ | - | - | - | if granted⁴ |
| Customer directory | ✓ | ✓ | - | ✓ | - | if granted |
| Reports & CSV exports | ✓ | ✓³ | - | - | - | if granted |
| Users, roles, colours, settings, statuses, audit log | ✓ | - | - | - | - | - |

The ERP inventory permissions (`products.*`, `warehouses.*`, `inventory.*`) and the Warehouse manager role are described in [docs/INVENTORY.md](docs/INVENTORY.md#permissions-and-roles).

The table above shows the role defaults. An Admin can change any non-Admin permission and the record scope (own / assigned / team / all) of each module for one person in *Users → Permissions*. The complete matrix of every permission, role default, module level and default scope is generated from the code in [docs/modules/PERMISSIONS.md](docs/modules/PERMISSIONS.md).

¹ An Admin can restrict Sales to editing only the appointments they created (Settings → "Sales can edit any appointment").
² Configurable (Settings → "Technicians see customer phone numbers").
³ Configurable (Settings → "Sales can view reports").
⁴ Amounts in the history are shown as "(hidden)" to Viewers.

Rules worth knowing:

- A technician requesting someone else's appointment - by URL, API or guessed ID - gets the same **404** as for a non-existent record. All list, calendar, dashboard and export queries are scoped the same way.
- Fields a user may not see are **removed from API responses** (not just hidden), and users cannot search by data they may not see (e.g. phone numbers).
- The original Sales creator, the acting user and role always come from the session. Values sent by the browser for these are ignored. Only an Admin may record a booking *on behalf of* a Sales employee, and only at creation.
- Changing a user's role, permissions, email or active state signs them out everywhere. You cannot deactivate yourself, and the last active Admin cannot be removed.
- State-changing API requests from another origin are rejected (in addition to `SameSite` cookies).

## How double-booking is prevented

A technician can never hold two overlapping appointments in a status that blocks the schedule. This is enforced at three levels:

1. **Live check in the form.** As soon as a date, time and duration are chosen, every active technician is shown as *Available* or *Busy* (with the clashing appointment). Busy technicians cannot be ticked.
2. **Authoritative check on save (server).** Inside a database transaction the server takes a PostgreSQL advisory lock per selected technician (in sorted order, so no deadlocks), then checks each technician individually for overlaps using real start **and** end times (half-open intervals, so 10:00-11:00 and 11:00-12:00 are fine). The appointment being edited is excluded from its own check. Requests for the same technician are serialised, so two simultaneous bookings cannot both pass.
3. **Database constraint (last line of defence).** `appointment_technicians` carries an `EXCLUDE USING gist (technicianId WITH =, tstzrange(startsAt, endsAt) WITH &&) WHERE (blocksSchedule)` constraint, so PostgreSQL itself rejects an overlapping row, even from a bug or a manual insert.

Cancelling (or moving to any status with *Blocks technician schedules* off) frees the time immediately. Re-activating a cancelled appointment re-runs the conflict check. Duplicate submissions (double clicks, retries) are idempotent via a client request ID, and concurrent edits of the same appointment are caught by optimistic locking ("changed by someone else - reload").

An optional **travel buffer** (Settings, default 0 minutes) requires a minimum gap between two jobs of the same technician.

All of this is covered by integration tests, including a test that fires six simultaneous bookings for the same technician and asserts exactly one succeeds.

## Dates, times and timezones

- Appointment times are stored as exact instants (`timestamptz`).
- Entry and display always use the **company timezone** from Settings (default `Africa/Cairo`), never the browser's timezone, so every user sees the same wall-clock time regardless of where their device is set. Calendar days, "today", reports and CSV exports use the same timezone.
- The end time is calculated from the start time and duration, and shown live in the form.

## Architecture

```
prisma/
  schema.prisma            data model
  migrations/              SQL migrations (incl. exclusion constraint + audit trigger)
  seed.ts                  development demo data
scripts/create-admin.ts    bootstrap the first Admin in production
src/
  app/
    (auth)/                login, set-password
    (app)/                 authenticated pages: dashboard, calendar, appointments,
                           customers, reports, users, settings, audit, profile
    api/                   JSON route handlers (thin: auth + parse -> service)
  server/                  server-only code (never shipped to the browser)
    auth/                  sessions, password hashing, rate limiting, tokens
    services/              business logic & data access (appointments, scheduling,
                           users, statuses, settings, reports, dashboard, audit ...)
    access.ts              permission checks and row-level scoping
    http.ts                API wrapper: session, origin check, safe error responses
  lib/                     shared, framework-free code: validation (zod), permissions,
                           time/timezone helpers, map-link handling, colours, types
  components/              UI (design-system primitives, layout, calendar, forms ...)
tests/                     Vitest unit + integration tests (real PostgreSQL)
e2e/                       Playwright browser tests
```

- **Validation**: the same Zod schemas validate in the browser (instant feedback) and on the server (authoritative).
- **Reads** happen in React Server Components via the service layer with the current user. **Writes** go through `/api/*` route handlers that call the same services. Every service function receives the acting user and checks permissions itself.
- **Errors**: services throw typed errors (validation, conflict, forbidden, not found, stale). The API returns them as structured JSON. Unexpected errors are logged on the server with a reference ID and the user only sees a generic message (no stack traces).
- **Freshness**: dashboard, list and detail pages refresh every 30 seconds and when the tab regains focus. The calendar re-fetches its range on the same schedule (an unchanged range costs a `304` with no body), and notifications poll every 60 seconds. Business data is never cached: every request reads the database.

## Database

Main tables: `users`, `sessions`, `password_tokens`, `login_attempts`, `customers`, `customer_locations`, `appointments`, `appointment_technicians`, `appointment_statuses`, `audit_logs`, `notifications`, `settings`, `attachments`, `complaints`, `maintenance_calls`, `check_ins`, `technician_positions`, `alerts_sent`, `transport_expenses`, `slot_holds`, `teams`; ERP inventory: `units`, `catalog_categories`, `brands`, `products`, `warehouses`, `warehouse_bins`, `stock_balances`, `stock_documents`, `stock_document_lines`, `inventory_movements`, `product_serials`, `document_sequences`, `stocktakes`, `stocktake_lines` (see [docs/INVENTORY.md](docs/INVENTORY.md)); ERP upgrade: `product_images`, `suppliers`, `sales_invoices`, `sales_invoice_lines`, `work_locations`, `attendance_reviews`, `evidence_rules`, `work_reviews`, `penalty_rules`, `violations`, `violation_events`, `deduction_entries` (see [docs/modules/](docs/modules/)).

Uploaded files are stored on disk under `UPLOAD_DIR` (default `./storage/uploads`), with their type, size and SHA-256 recorded in `attachments`. Back up that folder together with the database.

- Stable `cuid` IDs, plus a sequential appointment number shown as `APT-000123`.
- `appointments.createdById` is the permanent original Sales creator; `updatedById` is the last editor.
- Users are never deleted, only deactivated, so historical references survive. Foreign keys use `ON DELETE RESTRICT` for appointment data, and appointments are cancelled, never deleted.
- Check constraints for time ranges, durations and colour formats; indexes for the common filters (dates, status, creator, technician, customer, area, building, phone digits).
- Audit rows are append-only and cannot be truncated (triggers). Teams cannot be deleted (trigger). Attachment rows can only be marked removed, never changed or deleted (trigger). Check-ins are append-only (trigger). Transport expenses are never deleted and their amount, person and day never change (trigger). Complaints cannot be deleted (trigger); ratings and grades are 1–5 and always stored with who gave them and when (check constraints). Inventory movements are append-only, posted stock documents cannot change, balances cannot go negative unless the warehouse allows it, and closed stocktakes cannot change (triggers).

## Testing

```bash
npm test            # 233 unit + integration tests (needs TEST_DATABASE_URL; that database is wiped)
npm run test:e2e    # 33 Playwright tests against a running, seeded app
```

What is covered:

- **Scheduling**: multi-technician creation; partial, full and containing overlaps; back-to-back bookings; per-technician checks; **simultaneous conflicting bookings**; the DB constraint when the service is bypassed; reschedule with self-exclusion; cancellation freeing the slot; re-activation re-checking; travel buffer; idempotent duplicate submissions; optimistic locking.
- **Permissions**: technician scoping (lists, calendar, details, 404 for others' jobs), technician read-only for every write, viewer restrictions and redaction (no phone/address/internal notes unless granted, no phone search), Sales vs Admin powers, history redaction.
- **Users**: automatic technician availability after creation, deactivation removing them from assignment, colours, invitation links (single use), duplicate emails, last-Admin protection, session revocation.
- **Audit & reports**: history entries with old/new values, append-only enforcement, report aggregates, CSV without internal notes and with formula-injection protection.
- **Booking details and field work**: visit type, customer confirmation with optimistic locking, closed weekdays (Admin override only), follow-up links scoped for technicians; the technician's visit outcome with a mandatory report, notifications, and the "needs another visit" dashboard alert until a follow-up is booked.
- **Leave**: requests, approval/rejection, Admin-recorded leave, overlap and date rules; approved leave refusing bookings on company-local days (including visits that cross midnight), re-checks only when a booking moves to other days or is re-activated, existing bookings reported to their Sales creators and flagged on the dashboard.
- **Payments**: price/deposit/extra-fee validation (also on partial edits), per-role redaction (technicians only see what to collect, viewers see no amounts, history amounts hidden), collections recorded with the outcome, cash custody from collection to the accountant's receipt (corrections, non-cash payments, stale receipts, office collections), the monthly statement totals by method, balances owed, and the finance CSV.
- **Inventory**: model names unique regardless of case, serial normalisation and duplicate refusal, custody hand-over and return with notifications, technicians seeing only their own custody, append-only movement history, installation only from the technician's own custody (or from the store by a manager), warranty from the visit date, refusal of unknown / faulty / already-installed serials without partial changes, and the faulty-unit swap.
- **Day plan**: grouping of a day's active visits per technician (cancelled/postponed left out, unassigned listed separately), shared visits, amounts still to collect, WhatsApp number normalisation (local 0… numbers become 20…) and message text.
- **SQL reads**: the hand-written list/calendar/export queries return exactly what the Prisma filters return (300 random filter combinations), including literal `%`/`_` in search terms.
- **API**: login/logout with cookies, generic login errors, rate limiting, cross-origin rejection, malformed JSON, 401/403/404/409 responses, server-assigned creator.
- **Browser (Playwright)**: booking with two technicians, separate apartment/floor, Open Location link, rescheduling with history, cancellation, a real race where a colleague books the technician first (conflict shown, form data kept), calendar legend and panel, technician and viewer restrictions, no horizontal scrolling at 390 px on every main page, mobile navigation, a technician recording the visit outcome, Sales recording the customer's confirmation, a technician asking for leave that the Admin approves (the technician then cannot be booked that day), a technician collecting cash that the Admin then receives on the finance page, the store handing serials to a technician who installs one at the visit (warranty shown, custody updated), Sales opening the day plan with a WhatsApp link per technician, and the Arabic interface (right-to-left layout, switching languages, Arabic statuses and validation messages, phone layout, drawer opening from the right).
- **Photos and delivery proof**: who may add, see and remove each kind (Sales, the assigned technician, other technicians, viewers, finance), real file-type checks (no SVG or renamed files), one current signature, the 20-photo limit, append-only rows (trigger), the checklist limited to the product's items without bumping the booking version, the delivery rules off by default, and when on: the missing items listed, the transfer proof for non-cash collections, managers never blocked, the serial-required rule; through the API: raw uploads, private caching headers, 401/404 for other readers, oversized and cross-site uploads refused.
- **Complaints and after-sales**: Aura's monthly numbering, the warranty snapshot, who may open, assign, resolve, close and reopen (technicians only see their own open complaints), notifications, optimistic locking, the full audit trail, the delete trigger, resolution by finishing the linked maintenance visit; ratings and grades (range, who, finished visits only, booking version untouched, database checks); maintenance calls once per milestone on installations; the satisfaction, quality and maintenance lists with Aura's windows and the dashboard counts; through the API: 201 on opening, 403 for technicians, translated validation, 409 on a stale version.
- **Field tracking**: distance, arrival-time and points rules; late arrival and early departure from the working-day settings, far flags from the company and the customer's pin, duplicate presses, "call the customer before setting off", START/DONE recorded with the outcome, the repeat-visit fee added once for customer-caused problems with an audit entry, notifications, the append-only trigger; the live board states and colours and who may see it; late alerts sent once a day, only on working days and hours, and the secret-protected endpoint (503 / 401 / 200); attendance (days, lateness, early leave, leave, sick days, absences on visit days) and the month's points.
- **Expenses and the car**: claiming only for one's own visits, amount checks, one receipt, receipts only for the owner and the Accountant, cancelling a mistake, the append-only trigger, the month by person and paying one person's pending expenses; the driver seeing only car visits, unticking the car clearing its place, Aura's stop order and warnings, manual order by the head of installations only, the car's check-ins (late leave, far drop, duplicate press, coming back before leaving refused), the car on the board and in attendance, and the booking warnings.
- **Booking helpers**: Aura's quotation parser on a saved page (English and Arabic headers) and price hiding; area-centre matching in Arabic and English; only Admins booking past dates while old bookings stay editable; the new booking fields with history; holds against other Sales, released on booking, refused on booked technicians, ignored once expired, overridable by Admins; the suggestion score; reading quotations only from the allowed host (redirects included) through a local stand-in server, stored on the visit and hidden from technicians; car stops ordered by area centre; reports by area.
- **ERP inventory**: catalogue validation and SKU / barcode uniqueness, warehouses and vans, every document type, negative-stock refusal (also in the database), units and serials, reversals, immutability triggers, simultaneous postings and duplicate requests, stocktakes from snapshot to approved adjustment, access by role, the API and the browser flows in both languages (details in [docs/INVENTORY.md](docs/INVENTORY.md#testing)).
- **Localization**: both dictionaries have the same keys and placeholders, every stored enum value has a name in both languages, Arabic plural forms, encoded server messages, Arabic dates and amounts; the API answers in Arabic by default and keeps a browser's chosen language at sign-in.

CI (`.github/workflows/ci.yml`) runs lint, typecheck, all tests, the production build and the browser tests against PostgreSQL 16. Its database user is the service container's superuser, so CI does not exercise the non-superuser (`CREATEROLE` on PostgreSQL 16+) provisioning path of the database-permission tests; run those with the two-role setup above to cover it.

## Deployment

Any Node.js host (a VM, Docker, Render, Railway, Fly.io, ...) plus a managed PostgreSQL 14+ database:

```bash
npm ci
npm run db:migrate          # prisma migrate deploy
npm run build
ADMIN_EMAIL=owner@company.com ADMIN_NAME="Owner" ADMIN_PASSWORD='a-strong-password-1' npm run create-admin
npm start                   # or: npx next start -p $PORT
```

Then sign in, set the timezone in **Settings**, and add Sales, Technician and Viewer accounts in **Users** (each new account gets a one-time link to set their password).

Production checklist:

- Serve over **HTTPS** and set `APP_URL` to the public `https://` URL. Session cookies are marked `Secure` for requests that arrive over HTTPS: directly, with `X-Forwarded-Proto: https` from the proxy, or for the `APP_URL` host. Have the proxy send `X-Forwarded-Proto`.
- Behind a reverse proxy that appends `X-Forwarded-For`, set `TRUSTED_PROXY_HOPS=1` (the number of such proxies) and block direct access to the app's port; that turns on the per-address sign-in limit. Without it the header is ignored, because any client can send it; the per-account and global limits apply regardless. See [docs/AUTH_AND_REQUEST_SECURITY.md](docs/AUTH_AND_REQUEST_SECURITY.md) for sign-in limits, the password worker pool and request body limits.
- Back up the PostgreSQL database and the upload folder (`UPLOAD_DIR`) regularly, at the same time. `scripts/backup.ts` makes one verified backup generation of both (dump checked with `pg_restore`, every file hashed, manifest written last); the Windows launcher runs it daily and before every database update (docs/OR_VIP_WINDOWS_LAUNCHER.md, "Backups"). Keep a copy on another device.
- Check-ins need **HTTPS**: browsers only give the phone's location to secure pages (and `localhost`). Without it, check-ins are recorded without a location and shown as such.
- Late alerts: set `CRON_SECRET` (16+ characters) and call `POST /api/cron/late-check` with `Authorization: Bearer <CRON_SECRET>` every 15 minutes. On Windows:
  ```bat
  schtasks /Create /SC MINUTE /MO 15 /TN "IMS late alerts" /TR "curl.exe -s -X POST -H \"Authorization: Bearer YOUR_SECRET\" https://your-app/api/cron/late-check"
  ```
  On Linux, a cron line with the same `curl` works. Alerts go to the Admins' in-app notifications, once per item and day, only on working days between the start of the working day and 20:30.
- Do **not** run `npm run db:seed` in production (it refuses unless forced).

Serverless platforms work too. Use a pooled connection string for `DATABASE_URL` if your provider recommends one. Keep the database close to the app (same region): each page needs a few database round trips, so distance adds directly to every page load.

## Environment variables

| Variable | Required | Description |
|---|:-:|---|
| `DATABASE_URL` | ✓ | PostgreSQL connection string |
| `APP_URL` | ✓ | Public base URL; used in password links. Cookies for requests to an `https://` APP_URL host are `Secure` |
| `SESSION_TTL_HOURS` | | Session lifetime (default 12) |
| `TEST_DATABASE_URL` | tests | Separate, disposable database for `npm test` (must differ from `DATABASE_URL`) |
| `SEED_PASSWORD` | | Password for demo accounts (default `ChangeMe123!`) |
| `ADMIN_EMAIL` / `ADMIN_NAME` / `ADMIN_PASSWORD` | | Inputs for `npm run create-admin` |
| `CRON_SECRET` | | Enables `POST /api/cron/late-check` for a scheduler (at least 16 characters) |
| `QUOTE_HOSTS` | | Hosts whose quotation pages may be read (comma-separated, default `aura.eg,www.aura.eg`); nothing else is fetched |
| `UPLOAD_DIR` | | Folder for visit photos, signatures and proofs (default `./storage/uploads`); outside `public/`, backed up with the database |
| `MAX_UPLOAD_MB` | | Largest accepted upload in MB (default 8) |
| `E2E_BASE_URL` | | Point Playwright at an already running app |
| `ALLOWED_DEV_ORIGINS` | | Development only: other hostnames (comma-separated) that may open the dev server, e.g. the machine's network IP |
| `NEW_ADMIN_PASSWORD` | | Non-interactive input for `npm run reset-admin-password -- --yes` |
| `TRUSTED_PROXY_HOPS` | | Reverse proxies in front of the app that append `X-Forwarded-For` (default 0: the header is ignored) |
| `AUTH_HASH_THREADS` / `AUTH_HASH_MAX_QUEUE` / `AUTH_HASH_QUEUE_TIMEOUT_MS` / `AUTH_HASH_JOB_TIMEOUT_MS` | | Password-check worker pool (defaults: min(2, cores − 1) threads, 12 × threads queued, 5 s, 10 s) |
| `AUTH_HASH_PRIORITY_RESERVE` / `AUTH_HASH_MAX_PER_CLIENT` | | Pool places kept for known devices and signed-in users (default a third), and checks per client at once (default 2) |
| `LOGIN_MAX_FAILURES_PER_ACCOUNT` / `LOGIN_MAX_FAILURES_PER_ACCOUNT_TOTAL` / `LOGIN_MAX_FAILURES_PER_IP` / `LOGIN_FAILURE_WINDOW_MINUTES` / `LOGIN_MAX_FAILURES_GLOBAL_PER_MINUTE` | | Sign-in limits (defaults 5 per account per client, 10 per account across addresses, 30 per address per 15 minutes, 300 per minute overall); see the docs for known devices |
| `UPLOAD_MAX_INFLIGHT_MB` / `UPLOAD_IDLE_TIMEOUT_MS` / `UPLOAD_TOTAL_TIMEOUT_MS` | | Upload bodies being received at once per process (default 256 MB), and their idle / total timeouts (30 s / 15 min) |
| `UPLOAD_MAX_INFLIGHT_PER_USER_MB` / `UPLOAD_MAX_CONCURRENT_PER_USER` / `UPLOAD_MIN_RATE_KBPS` / `UPLOAD_MIN_RATE_GRACE_MS` | | One user's share of the upload budget (64 MB, 3 at once) and the slowest accepted upload speed after a grace period (8 KiB/s after 10 s) |
| `LOGIN_MAX_SUCCESSES_PER_ACCOUNT` | | Successful sign-ins per account per window (default 100) |
| `LOGIN_ATTEMPT_RETENTION_DAYS` | | Days raw sign-in records are kept (default 30) |
| `JSON_BODY_TIMEOUT_MS` | | Longest time a JSON request body may take to arrive (default 60000) |

No secrets are committed. `.env` is git-ignored and `.env.example` documents the format.

## Branding

OR VIP Tech Solutions identity (see the screenshots in [docs/or-vip/](docs/or-vip/)).

- **Logo.** `public/brand/logo.png` is a straight crop of the supplied artwork (`docs/brand/or-vip-logo-source.jpg`); it is never redrawn, recoloured or stretched. The artwork carries its own deep-navy background, so it is always shown on that navy plate: flush in the navy sidebar and on the sign-in brand panel, and with a thin silver frame on light pages. `public/brand/mark.png`, `src/app/icon.png` (favicon) and `src/app/apple-icon.png` are crops of the globe emblem (the "O").
- **Palette** (from the logo): Deep Navy `#071A3D` for navigation and structure, Royal Blue `#0757D8` for primary actions and active states, Electric Blue `#00A8FF` only for small highlights, Metallic Silver `#DCE4F2` for borders, Soft Background `#F4F7FC` behind data-heavy screens. White on Royal Blue is 6.2:1 (WCAG AA); every text/background token pair in both themes was checked for AA contrast.
- **Themes.** Light and dark are separate token sets in [`src/app/globals.css`](src/app/globals.css), not an automatic inversion. The sidebar is Deep Navy in both; the `.nav-surface` class re-maps the neutral tokens inside it so every control there follows the navy look.
- **Charts.** Series colours (`--series-1` Royal Blue, `--series-2` orange) were validated as a categorical palette (lightness band, chroma, colour-blind separation, contrast) on the light and dark surfaces. Counts are always written next to colours.
- The default Sales calendar colours were checked as a categorical palette on both light and dark backgrounds, and every colour is always shown next to the person's name.
- Typefaces: Poppins (Latin) and Cairo (Arabic), self-hosted by `next/font` at build time.

## Notifications - what is and isn't included

- **Included:** in-app notifications (bell icon): technicians hear about assignments, removals, reschedules, updates, status changes, cancellations and complaints assigned to them; Sales hear about visit outcomes, technicians on the way, arrivals, problems and resolved complaints; Admins hear about leave requests, new complaints, problems, late arrivals, early departures and late alerts. Pages and the calendar also refresh automatically.
- **Not included:** email, SMS, WhatsApp or push. No such service is configured, so nothing is sent outside the app. Invitation and password-reset links are shown to the Admin, who passes them on. Adding an email provider would mean sending those links (and optionally the in-app notifications) from `src/server/services/users.ts` and `notifications.ts`.

## Performance

Measured on a production build with 33,000 appointments and 30,000 customers: pages respond in 12–75 ms with the database on the same machine and 30–145 ms with 20 ms of network distance to it; the calendar renders a month of 1,350 events without blocking the browser. What was slow, what changed and all measurements are in [docs/PERFORMANCE.md](docs/PERFORMANCE.md).

Judge speed on `npm run build && npm start`, not `npm run dev`: the development server compiles each page the first time it is opened and is several times slower.

## Known limitations

- No map picker or geocoding: Sales paste a map link (or coordinates). Coordinates can be read automatically from full Google Maps URLs. Short links (`maps.app.goo.gl`) are saved and opened as-is.
- Text search uses PostgreSQL `ILIKE` with `pg_trgm` indexes; search terms shorter than 3 characters cannot use them and scan instead.
- Recurring appointments are not implemented. Visit attachments are images (JPEG, PNG, WebP) and, since the ERP upgrade, videos (MP4, MOV, WebM); browsers that cannot decode a photo (e.g. HEIC on some desktop browsers) ask for another one.
- Two languages only (Arabic and English). Numbers use Western digits in both. Admin-defined names (statuses have an optional Arabic name; product models, areas and people do not) are shown as entered.
- WhatsApp messages are never sent automatically: the day plan opens WhatsApp with the text filled in (no WhatsApp Business API or e-mail provider is connected). Numbers without a country code are treated as Egyptian.
- The repeat-visit fee is entered by Sales rather than set automatically.
- Aura features still partial: transport expenses are not in the finance CSV; drivers are not notified of every status change on a car visit; the smart-home readiness reminder is on the booking form and the visit, not on the dashboard. Some features work differently on purpose (PIN login, fixed periods, order numbers, Google Sheets sync, "book anyway" over a conflict); see [docs/FEATURE_MIGRATION_MATRIX.md](docs/FEATURE_MIGRATION_MATRIX.md).
- The legacy serial custody is not yet moved into the inventory ledger, and there are no purchase orders; each module's limitations are listed in its page under [docs/modules/](docs/modules/).
- No e-mail is sent: Aura's morning e-mail and e-mailed late alerts need an e-mail provider, which is not configured. Late alerts arrive as in-app notifications, and the day plan shows the morning summary. See [docs/FEATURE_MIGRATION_MATRIX.md](docs/FEATURE_MIGRATION_MATRIX.md) and [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md).

## Documentation

| Document | What it covers |
|---|---|
| [docs/USER_GUIDE_AR.md](docs/USER_GUIDE_AR.md) | دليل الاستخدام بالعربي، خطوة بخطوة لكل دور |
| [docs/ERP_UPGRADE_AUDIT.md](docs/ERP_UPGRADE_AUDIT.md) | The audit before the ERP upgrade and the safe database strategy |
| [docs/modules/AUTHENTICATION.md](docs/modules/AUTHENTICATION.md) | Sign-in, sessions, password links, the password visibility toggle |
| [docs/modules/PERMISSIONS.md](docs/modules/PERMISSIONS.md) | Roles, individual permissions, levels, data scopes, teams, templates; the full matrix (generated from the code) |
| [docs/modules/AUDIT_LOG.md](docs/modules/AUDIT_LOG.md) | What is recorded, request context, immutability, corrections, export |
| [docs/PERMISSIONS_AUDIT_PLAN.md](docs/PERMISSIONS_AUDIT_PLAN.md) | The audit and plan behind individual permissions, scopes and the audit log upgrade |
| [docs/modules/INVENTORY.md](docs/modules/INVENTORY.md) | Stock, ledger, posting rules (design details in [docs/INVENTORY.md](docs/INVENTORY.md)) |
| [docs/modules/PRODUCTS.md](docs/modules/PRODUCTS.md) | The product catalogue |
| [docs/modules/PRODUCT_VARIANTS.md](docs/modules/PRODUCT_VARIANTS.md) | Colours and configurations as stock-keeping variants |
| [docs/modules/SKU_AND_BARCODE.md](docs/modules/SKU_AND_BARCODE.md) | Automatic codes and internal barcodes |
| [docs/modules/WAREHOUSES.md](docs/modules/WAREHOUSES.md) | Warehouses, vans and bins |
| [docs/modules/STOCK_DOCUMENTS.md](docs/modules/STOCK_DOCUMENTS.md) | Receipts, issues, transfers, returns, adjustments, suppliers, visit links |
| [docs/modules/STOCKTAKES.md](docs/modules/STOCKTAKES.md) | Physical counts |
| [docs/modules/EXCEL_IMPORT_EXPORT.md](docs/modules/EXCEL_IMPORT_EXPORT.md) | Excel template, import and export |
| [docs/modules/SALES_ANALYTICS.md](docs/modules/SALES_ANALYTICS.md) | Sales invoices and sales analytics |
| [docs/modules/ATTENDANCE.md](docs/modules/ATTENDANCE.md) | Clock-in / clock-out with a photo, geofences, daily review |
| [docs/modules/GPS_TRACKING.md](docs/modules/GPS_TRACKING.md) | Check-ins with location, live board, late alerts |
| [docs/modules/TECHNICIAN_MANAGEMENT.md](docs/modules/TECHNICIAN_MANAGEMENT.md) | The field team end to end |
| [docs/modules/WORK_EVIDENCE.md](docs/modules/WORK_EVIDENCE.md) | Evidence rules, videos, review workflow |
| [docs/modules/PENALTIES_AND_DEDUCTIONS.md](docs/modules/PENALTIES_AND_DEDUCTIONS.md) | Violations, warnings, deductions, approval, finance entries |
| [docs/modules/DATA_ENTRY.md](docs/modules/DATA_ENTRY.md) | Searchable pickers, defaults, drafts, bulk entry |
| [docs/modules/PERFORMANCE.md](docs/modules/PERFORMANCE.md) | ERP performance work and before / after measurements |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | The earlier performance audit (October 2026) |
