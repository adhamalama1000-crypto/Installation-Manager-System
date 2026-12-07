# OR VIP — Windows desktop launcher

Double-click the **OR VIP** icon on the desktop. The launcher checks the computer, starts Docker
Desktop and the database, prepares the program, starts the application server and opens OR VIP in
the browser. Nobody has to type commands.

اضغط مرتين على أيقونة **OR VIP** على سطح المكتب: يتم فحص الجهاز وتشغيل Docker وقاعدة البيانات
وتجهيز البرنامج وتشغيل الخادم وفتح النظام في المتصفح تلقائيًا، بدون كتابة أي أوامر.

---

## 1. Install (once per computer)

You need **Windows 10 version 2004 (build 19041) or newer, or Windows 11**, and an internet
connection for the first setup.

1. Put the OR VIP program folder somewhere permanent, for example `C:\OR VIP\Installation-Manager-System`.
   Do not move or rename it later (the shortcuts and the database volume belong to this folder;
   see [Moving the folder](#moving-the-folder)).
2. Open the folder, then `scripts\windows`, and double-click **`Setup OR VIP.cmd`**.
3. Answer the questions. Setup:
   - checks Windows, **Node.js LTS** and **Docker Desktop**, and offers to install what is missing
     with Windows Package Manager (winget), or opens the download page;
   - creates the `.env` configuration (an existing `.env` is never replaced unless you type `YES`,
     and it is backed up first);
   - starts the database, installs the program components and prepares the database
     (forward-only updates; **existing data is never deleted, reset or replaced by demo data**);
   - asks for the first **Admin account** if the database has none;
   - builds the program, creates the **OR VIP** desktop icon and an **OR VIP** Start-menu folder;
   - starts OR VIP once to prove that everything works.

If Docker Desktop or Node.js was just installed, Windows may ask you to restart. Restart, open
Docker Desktop once (accept its terms), and run `Setup OR VIP.cmd` again — it continues where it
stopped and skips what is already done.

Setup can be run again at any time to check or repair an installation. It never deletes data.

## 2. Daily use

| What | How |
|---|---|
| Start OR VIP | Double-click **OR VIP** on the desktop |
| Open it again | Double-click the icon again (it opens the running system; it never starts a second copy) |
| Stop | Start menu → OR VIP → **Stop OR VIP**, or the **Stop** button in the OR VIP window |
| Restart | Start menu → OR VIP → **Restart OR VIP**, or the **Restart** button |
| Logs | Start menu → OR VIP → **OR VIP logs**, or the **Logs** button |
| Check / repair | Start menu → OR VIP → **OR VIP setup** |

The OR VIP window shows each step with its status (English and Arabic):

1. Checking system requirements — فحص متطلبات النظام
2. Starting Docker — تشغيل Docker
3. Starting PostgreSQL — تشغيل قاعدة البيانات
4. Checking dependencies — فحص مكونات البرنامج
5. Preparing database — تجهيز قاعدة البيانات
6. Starting application server — تشغيل خادم النظام
7. Application running — النظام يعمل

When it shows **Application running**, OR VIP opens at <http://localhost:3000>. You can close the
window; OR VIP keeps running until you stop it or shut down Windows.

**First start after installing or updating** takes a few minutes (components and the production
build are prepared once). A normal start takes seconds: nothing is reinstalled or rebuilt unless
the program actually changed.

**After a Windows restart** just double-click the icon again. Docker Desktop is started and waited
for automatically; old process records from before the restart are recognised and discarded.
To start OR VIP automatically when you sign in, run setup with `-StartWithWindows`
(or `create-desktop-shortcut.ps1 -StartWithWindows`).

## 3. When something goes wrong

Every problem is shown in English and Arabic with what to do, and written to the log. Click
**Logs** to open the folder (`.orvip\logs` in the program folder).

| Message | What to do |
|---|---|
| Node.js is not installed / too old | Install Node.js LTS from <https://nodejs.org>, then start again |
| Docker Desktop is not installed | Install it from <https://www.docker.com/products/docker-desktop/>, restart Windows if asked |
| Docker Desktop did not become ready | Open Docker Desktop, wait for "Engine running", click **Try again** |
| Docker is using Windows containers | Docker icon near the clock → *Switch to Linux containers* |
| Port 5433 is already used | Another PostgreSQL is running; close it, or change `IMS_DB_PORT` and `DATABASE_URL` together |
| The configuration file (.env) is missing / not valid | Run **OR VIP setup** |
| The database refused the user name or password | `DATABASE_URL` in `.env` is wrong (the password is never shown on screen or in logs) |
| The database did not answer | Check Docker Desktop, or your own PostgreSQL server |
| Port 3000 is already used by another program (name) | Close that program, or set another `appPort` (see §5) |
| The application server stopped while starting | Send `.orvip\logs\server.log` to support |
| Updating the database failed / needs a manual check | Nothing was deleted; send the logs to support |

`check-prerequisites.ps1` prints a read-only report of everything OR VIP needs.

## 4. What the launcher guarantees

- **Your data is never deleted.** The launcher never runs `db:reset`, `prisma migrate reset`,
  `SEED_FORCE`, `db:seed`, `docker compose down` or anything that removes a volume. Database
  updates use `prisma migrate deploy` (forward-only) **only when updates are pending**, and only
  after a **verified backup** of the database and the uploaded files (see [Backups](#backups)).
  If the backup fails, the update is not applied.
- **Stopping never touches the database.** Stop ends only the application server. The database
  container keeps running (it has `restart: unless-stopped`); `stop-or-vip.ps1 -StopDatabase`
  stops it (never removes it).
- **Only its own processes.** The launcher records the process id **and start time** of the server
  it started (`.orvip\server.json`) and stops only that process tree. Other Node.js programs,
  Docker containers, or an OR VIP server started some other way are never stopped. A process id
  re-used after a Windows restart is recognised by its different start time and left alone.
- **No duplicates.** A second double-click while OR VIP runs just opens the browser. Two launches
  at the same moment are serialised (the second waits for the first).
- **No endless waiting.** Every wait has a limit (Docker 240 s, database 90 s, server 120 s,
  installs and builds their own limits) and then shows a clear message.
- **No secrets on screen or in logs.** Connection strings are shown as
  `postgresql://ims:****@localhost:5433/installation_manager`; every log line is masked. Shortcuts
  and scripts contain no passwords. A new Admin password goes to the one process that creates the
  account, never to disk.
- **No reinstall on every start.** `npm ci` runs only when `node_modules` is missing or
  `package-lock.json` / the Node.js major version changed; `npm audit fix --force` is never run.
  The production build runs only when the code changed.

### Database access (bundled database)

- **Only this computer can connect.** PostgreSQL is published on `127.0.0.1:5433` only
  (`docker-compose.yml`), not on the network. Other computers, and the internet, cannot reach it
  even when OR VIP itself is opened from the network (`listenOnNetwork`). Programs and users on
  *this* computer can still reach the port, so its Windows accounts must be trusted; anyone who
  controls Docker Desktop here controls the database.
- **No password is shared between installations.** Setup generates random passwords (40 letters
  and digits from Windows' cryptographic random generator; there is no default or fallback).
  Nothing in the repository contains a database password.
- **Two roles.**

  | Role | Used by | Rights |
  |---|---|---|
  | `ims` (administrator, bootstrap superuser of the container) | the launcher only: database updates (`prisma migrate deploy`), backups, setting up the application role | everything; owns the tables |
  | `ims_app` (application) | OR VIP itself, `count-admins`, `create-admin` | read and write rows; use sequences and functions; nothing else: not a superuser, cannot create roles or databases, owns no table, cannot change or drop tables, create temporary tables, disable triggers, truncate, read Prisma's migration history or files on the server |

  The protections inside the database (append-only and guard triggers, CHECK constraints) are
  meant to hold even if the application were compromised: `ims_app` cannot switch them off, and
  cannot create temporary tables that stand in for the tables a guard checks (the guard functions
  also always look in the real tables first, whoever runs them).
- **Where the passwords are.** `ims_app`'s password is in `.env` (`DATABASE_URL`), which the
  application needs. `ims`'s password is in `.orvip\secrets\database.json`, never in `.env`. Both
  files, and every `.env` backup, are readable only by the Windows user who runs OR VIP. Passwords
  go to other programs as environment variables of that one process, never on a command line;
  PostgreSQL receives them as SCRAM-SHA-256 verifiers (salted hashes), never in plain text.
- **Restarts** reuse the saved passwords; nothing is regenerated. Each start re-applies the
  `ims_app` rights (also to tables added by updates).
- **Updating an older installation** (whose `.env` still uses `ims` with the old fixed password)
  happens automatically on the first start after the update, without losing data:
  1. Docker re-creates the container once (new `127.0.0.1` address; the data volume is kept).
  2. Pending database updates run as before.
  3. `ims_app` is created with a new password and the launcher signs in with it to check it.
  4. Only then is `DATABASE_URL` in `.env` switched to `ims_app` (the old `.env` is kept as
     `.env.backup-<date>`, privately), and the old `ims` password is replaced by a new one.

  If step 3 fails, nothing is switched: OR VIP keeps working with its previous settings, shows a
  note, and tries again on the next start. If only the last step fails, the next start finishes it.
- **Recovery.** If `.orvip\secrets\database.json` is missing or unreadable (an unreadable file is
  kept as `database.json.unreadable-<date>`), the launcher generates a new administrator password
  and sets it from inside the container, where it needs no password. `.env` and the secrets file
  are never written over in place: the new content goes to a private temporary file next to it,
  is checked, and then replaces the file in one rename, so an interrupted write leaves the
  previous file in place. Leftover temporary files (only `<name>.orvip-<32 hex digits>.tmp`, and
  only once they are more than 10 minutes old) are removed in two places: by each start, while it
  holds the launcher lock (next to `.env` and in `.orvip\secrets`), and by each private write,
  setup's included (which runs outside the lock), for the file being written; nothing is restored
  from them. A missing `.env` is **never restored automatically**: every
  `.env.backup-<date>` is a copy of the settings from *before* a change (the one taken by the
  upgrade still uses the administrator role `ims`), so bringing one back could reactivate old or
  administrator credentials. OR VIP stops instead, and its message names the folder and the
  backups. The prerequisite check only reports this; it changes nothing. To recover, copy a
  backup to `.env` yourself only if you know it is current, or run **OR VIP setup**: it writes a new `.env` and gives `ims_app` a new password on the next start.
  A `before-migrate-*.dump` backup holds the data and the rights on it, not the roles themselves
  (roles belong to the database server): after restoring it into a new container, the next start
  re-creates `ims_app`, its rights and both passwords.
- **External database** (`databaseMode: external`): nothing changes. OR VIP uses `DATABASE_URL`
  for everything; give it a role that is not a superuser where your server allows.

### Backups

A backup is one **generation** in `.orvip\backups\generations\<date>-<time>-<reason>\`:

| File | Content |
|---|---|
| `database.dump` | The whole database (`pg_dump`, custom format) |
| `uploads\` | A copy of every uploaded file (photos, signatures, receipts, proofs), including files of deleted records |
| `manifest.json` | When, why (`manual`, `scheduled`, `before-migrate`), the program commit, the database's latest migration, and the SHA-256 of the dump and of every file |

- **Verified before it counts.** The dump must pass `pg_restore --list` and a full read of every
  data block (the list alone does not notice a dump whose end is missing), and its SHA-256 is
  checked again on disk. Every file is hashed while copied and again from the copy. The
  generation is built under a temporary name (`.incomplete-…`) and only gets its final name when
  everything has passed; a failed or interrupted backup leaves nothing behind and never touches
  earlier generations.
- **When.** Daily at 02:30 (a Windows scheduled task created by setup, for the Windows user who
  ran it; it runs when that user is signed in and Docker Desktop is running, and catches up later
  if the computer was off), before every database update, and whenever you double-click
  **`Backup OR VIP.cmd`**. Only one backup runs at a time.
- **Status.** `scripts\windows\backup-or-vip.ps1 -Status` shows the scheduled task, the newest
  backup and the last result. OR VIP's window warns when the last backup failed or the newest one
  is older than 48 hours. `backup-or-vip.ps1 -Install [-At HH:mm]` creates the task again (one per
  folder; running it twice replaces it).
- **Private.** `.orvip\backups` is readable only by the Windows user who runs OR VIP; if that cannot
  be set, no backup is made. Backups contain all business data, including personal data and
  password hashes: treat copies of them accordingly.
- **Order and the computer clock.** Every generation gets a sequence number in its manifest, one
  higher than any before it (kept in `.orvip\backups\sequence.json` and checked against the
  manifests, so deleting that file does not reuse a number). "Newest" and "oldest" mean this
  number, not the folder name or the clock: a backup made while the clock is wrong (for example
  reset to an earlier year) is still the newest, is never removed by its own retention run, and
  its manifest records a warning that the clock is behind the previous backup. OR VIP's window
  also warns when the clock is behind the newest backup. Two backups in the same second get
  `-2`, `-3`, ... names; an existing folder is never overwritten. Generations from before
  sequence numbers existed are ordered by their completion time and come before numbered ones.
- **Free disk space.** Before anything is written, the backup checks the free space of the disk
  that holds `.orvip\backups` (which may differ from the database's disk) and refuses, with a
  message and nothing changed, unless the estimate fits and a reserve stays free afterwards. It
  checks again after the database dump, before copying the uploaded files. If the free space
  cannot be read, no backup is made. Old generations are **never** deleted to make room.
  - Estimate = database dump estimate + the exact size of every uploaded file + 10 % + 64 MB.
  - Reserve = 5 % of the disk, at least 2 GB and at most 20 GB.
  - The dump estimate is the database's size on the server (`pg_database_size`, which includes
    indexes and free space and is in practice larger than the compressed dump), or else 1.5 x the
    previous dump, or else 1 GB. It is an estimate: a database that grows a lot during the backup,
    or another program filling the disk at the same time, can still run the disk full; the backup
    then fails and removes its temporary folder.
- **Retention.** The newest 14 complete generations (by sequence number) are kept; older ones are
  deleted only after a new backup has been verified, and the generation just made is never
  deleted. A generation that cannot be read is kept and reported, never deleted automatically.
  Files from older launcher versions (`before-migrate-*.dump`) are left as they are.
- **External database.** Backups need the PostgreSQL client tools (`pg_dump.exe` and
  `pg_restore.exe`, the server's version or newer) on `PATH`. Without them, database updates are
  **not** applied. Only setting the environment variable
  `ORVIP_ALLOW_UPDATE_WITHOUT_BACKUP=I-ACCEPT-UPDATING-WITHOUT-A-BACKUP` lets an update run without
  a backup, and it is reported as a warning.

**What backups do not cover yet:**
- They are on the **same disk** as the database and the program. A disk failure, a lost or stolen
  computer, or ransomware can take them too. Copy `.orvip\backups\generations` to another place
  (an external drive, a NAS) regularly, and keep one copy disconnected.
- **There is no restore tool yet.** Restoring is a manual task for support: restore
  `database.dump` into a new, empty database with `pg_restore`, and copy `uploads\` to the
  uploads folder, both from the same generation.
- Files uploaded **while** a backup runs may or may not be in it; their database rows are not in its
  dump either way, so a generation is consistent with itself. The database is dumped first, and
  the application writes a file before the row that refers to it and never deletes files.
- `.env` and `.orvip\secrets` are not in backups on purpose: they are recreated (run **OR VIP setup**;
  the administrator password is reset inside the container).
- **Never delete or replace the program folder to update or reinstall OR VIP**: the uploaded files
  (`storage\uploads`), `.env` and `.orvip` (including the backups) are inside it. In Docker Desktop,
  "Clean / Purge data", "Reset to factory defaults" and uninstalling Docker Desktop delete the
  database volume.

## 5. Configuration

`.env` is the application's own configuration (created by setup from `.env.example`). With the
bundled database, setup takes the database name and port from `docker-compose.yml` (the default
port is **5433**) and connects as `ims_app` with a newly generated password (see "Database
access" above). Change the port with `IMS_DB_PORT` and the same port in `DATABASE_URL`.

`.orvip\config.json` (optional, created by setup) holds launcher settings:

| Setting | Default | Meaning |
|---|---|---|
| `databaseMode` | `auto` | `docker` (bundled PostgreSQL in Docker Desktop), `external` (your own PostgreSQL server; Docker is not needed), `auto` (docker when `DATABASE_URL` points to this computer) |
| `appPort` | `3000` | Port of OR VIP (keep `APP_URL` in `.env` the same) |
| `listenOnNetwork` | `false` | `true` lets other computers on the network open OR VIP at `http://<this-pc>:3000` (Windows Firewall will ask once) |
| `dockerTimeoutSec`, `databaseTimeoutSec`, `serverTimeoutSec` | 240, 90, 120 | How long to wait before showing an error |
| `composeProject` | folder name | Remembered on first start so the same database volume is always used |

### Moving the folder

Docker names the database volume after the Compose project (`<project>_pgdata`). The launcher
remembers the project name in `.orvip\config.json`, so if you move the whole folder **including
`.orvip`**, the same data is used. Run **OR VIP setup** afterwards to recreate the shortcuts.

## 6. Files

```
scripts/windows/
  Setup OR VIP.cmd            double-click: first-time setup / repair
  Start OR VIP.cmd            double-click: same as the desktop icon
  Stop OR VIP.cmd             double-click: stop the application server
  Backup OR VIP.cmd           double-click: make a verified backup now
  backup-or-vip.ps1           backups (-Status, -Install, -Scheduled; see Backups)
  setup-or-vip.ps1            first-time setup (also -NonInteractive for automation)
  start-or-vip.ps1            the OR VIP window and start sequence (-NoGui, -NoBrowser)
  stop-or-vip.ps1             stop the server (-StopDatabase to also stop the container)
  restart-or-vip.ps1          stop + start
  check-prerequisites.ps1     read-only report
  create-desktop-shortcut.ps1 desktop icon + Start menu (-StartWithWindows)
  OrVip.psm1                  shared logic
  messages.json               every message in English and Arabic
  assets/or-vip.ico           icon made from the OR VIP emblem (16-256 px)
  lib/count-admins.mjs        setup helper (read-only)
  tests/                      Pester unit tests and end-to-end scenarios
scripts/db-roles.ts           the bundled database's roles: ims_app and its rights, password changes
scripts/backup.ts             backups: verified database dump + uploads + manifest, retention
.orvip/                       per computer, not in Git: logs, backups, server record, settings
  backups/generations/        backup generations (this Windows user only)
  secrets/database.json       the database administrator password (this Windows user only)
src/app/api/health/route.ts   GET /api/health: {"app":"or-vip-erp","status":"ok","database":"ok"}
```

Everything runs with **Windows PowerShell 5.1**, which is part of Windows 10 and 11; no extra
software is needed beyond Node.js and Docker Desktop. The shortcuts run the scripts with
`-ExecutionPolicy Bypass` for that one process only; the computer's policy is not changed.

Exit codes of `start-or-vip.ps1 -NoGui`: 0 running, 10 requirements, 11 `.env`, 20 Docker,
30 database, 40 components, 50 database update, 60 build, 70 port in use, 71 server stopped while
starting, 72 server did not answer, 73 server cannot reach the database, 80 busy, 90 unexpected.

## 7. Uninstall

Delete the desktop icon and the *OR VIP* Start-menu folder (and `OR VIP.lnk` in the Startup folder
if you enabled start with Windows), and the "OR VIP daily backup …" task in Task Scheduler.
Deleting the program folder also deletes the uploaded files and the backups: copy
`.orvip\backups\generations` somewhere safe first. The data stays in the Docker volume until you remove it in
Docker Desktop yourself.

## 8. Testing

**Automated, on a real Windows machine** — `.github/workflows/windows-launcher.yml` runs on every
change to the launcher:

- every script parses under Windows PowerShell 5.1 and is plain ASCII; PSScriptAnalyzer (errors);
- Pester unit tests (`tests/OrVip.Tests.ps1`): connection-string parsing and masking, `.env`
  parsing, migration-state classification, messages in both languages, timeouts, process-id
  re-use protection, port detection;
- end-to-end scenarios (`tests/Invoke-LauncherScenarios.ps1`) against a real PostgreSQL server:
  missing `.env`, invalid `.env`, first launch with no `node_modules` and an empty database
  (non-interactive setup, Admin account, build, desktop and Start-menu shortcuts), launching while
  already running, two launches at once, stop, stop twice, a normal launch that skips install and
  build, restart, recovery after a "Windows restart" with a re-used process id, port 3000 taken by
  another program, an OR VIP server started by hand, a wrong database password, the database
  service stopped, an application that crashes on start, deleted dependencies, the prerequisite
  report, the OR VIP window (rendered to `launcher-window.png` in the logs artifact), no secret in
  any log, and the row counts unchanged throughout.

**Manual, on a Windows PC with Docker Desktop** (the hosted Windows runners cannot run Docker
Desktop, so these steps need a real PC once):

1. Docker Desktop quit → double-click **OR VIP**: Docker Desktop starts, the window waits, OR VIP opens.
2. Docker Desktop already running, database container already running → opens within seconds.
3. Docker Desktop not installed → the window explains how to install it.
4. Another PostgreSQL on port 5433 → "Port 5433 is already used".
5. Restart Windows → double-click **OR VIP** → it recovers and opens.
6. Stop → `docker ps` still shows the database container; data still there after the next start.
7. With a pending migration (after an update) → a `...-before-migrate` generation appears in
   `.orvip\backups\generations` before it is applied; with Docker Desktop stopped during the
   backup, the update is not applied.
8. After setup → `backup-or-vip.ps1 -Status` shows the daily task; Task Scheduler has exactly one
   "OR VIP daily backup …" task for the folder, also after running setup again; `icacls
   .orvip\backups` lists only the current user; **Backup OR VIP.cmd** makes a generation.
