/**
 * Functional regression for PR #1 (F-01 / N-07): the application's own services, run while the
 * database connection is the restricted RUNTIME role, still do everything a normal day needs -
 * sign-in (rate-limit counters, sessions, device tokens), bookings (sequences, advisory locks,
 * the overlap constraint, audit entries), stock receipts and sales (guard triggers, document
 * numbers, ledger), expenses and complaints. Setup and cleanup use the bootstrap connection.
 */
import { randomBytes, randomInt } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { provisionRuntimeRole, withCredentials } from "../../scripts/db-roles";
import * as helpers from "../helpers";
import { dropRuntimeRole, requireDisposableTestDatabase } from "../runtime-role-helpers";

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const role = `ims_app_f${randomBytes(4).toString("hex")}`;
const password = Array.from({ length: 40 }, () => ALNUM[randomInt(ALNUM.length)]).join("");
const PASSWORD = "Password123";
const adminUrl = process.env.DATABASE_URL!;
const g = globalThis as unknown as { prisma?: unknown };
const adminClient = g.prisma;
let confirmedSaleId = "";

// The services, imported again after the connection was switched to the runtime role.
let svc: {
  db: typeof import("@/server/db");
  login: typeof import("@/app/api/auth/login/route");
  appointments: typeof import("@/server/services/appointments");
  warehouses: typeof import("@/server/services/inventory-warehouses");
  catalog: typeof import("@/server/services/inventory-catalog");
  documents: typeof import("@/server/services/inventory-documents");
  sales: typeof import("@/server/services/sales");
  expenses: typeof import("@/server/services/expenses");
  complaints: typeof import("@/server/services/complaints");
  password: typeof import("@/server/auth/password");
};

beforeAll(async () => {
  await requireDisposableTestDatabase(helpers.prisma);
  await helpers.resetDb();
  await helpers.seedStatuses();
  await provisionRuntimeRole(helpers.prisma, { role, password });
  // Fresh module instances that create their PrismaClient from the runtime role's URL.
  vi.resetModules();
  delete g.prisma;
  process.env.DATABASE_URL = withCredentials(adminUrl, role, password);
  svc = {
    db: await import("@/server/db"),
    login: await import("@/app/api/auth/login/route"),
    appointments: await import("@/server/services/appointments"),
    warehouses: await import("@/server/services/inventory-warehouses"),
    catalog: await import("@/server/services/inventory-catalog"),
    documents: await import("@/server/services/inventory-documents"),
    sales: await import("@/server/services/sales"),
    expenses: await import("@/server/services/expenses"),
    complaints: await import("@/server/services/complaints"),
    password: await import("@/server/auth/password"),
  };
});

afterAll(async () => {
  await svc?.db.prisma.$disconnect();
  process.env.DATABASE_URL = adminUrl;
  g.prisma = adminClient;
  await dropRuntimeRole(helpers.prisma, role);
});

describe("the application running as the runtime role", () => {
  it("really is connected as the runtime role (not the bootstrap superuser)", async () => {
    const [me] = await svc.db.prisma.$queryRaw<{ u: string; s: boolean }[]>`SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS s`;
    expect(me).toEqual({ u: role, s: false });
  });

  it("signs a user in (rate-limit counters, session and device token rows)", async () => {
    const user = await helpers.makeUser("SALES", { email: "runtime@test.local", passwordHash: await svc.password.hashPassword(PASSWORD) });
    const res = await svc.login.POST(
      new Request("http://localhost:3000/api/auth/login", { method: "POST", headers: { host: "localhost:3000", "content-type": "application/json" }, body: JSON.stringify({ email: user.email, password: PASSWORD }) }),
    );
    expect(res.status).toBe(200);
    expect(await svc.db.prisma.session.count({ where: { userId: user.id } })).toBe(1);
    expect(await svc.db.prisma.loginDevice.count({ where: { userId: user.id } })).toBe(1);
  });

  it("books, edits and protects appointments; sells from stock; records expenses and complaints", async () => {
    const sales = helpers.asCurrent(await helpers.makeUser("SALES"));
    const tech = await helpers.makeUser("TECHNICIAN");
    const manager = helpers.asCurrent(await helpers.makeUser("WAREHOUSE_MANAGER"));

    const a = await svc.appointments.createAppointment(sales, helpers.appointmentPayload({ technicianIds: [tech.id], totalPrice: 1000 }));
    expect(a.code).toMatch(/^APT-/); // sequence-numbered
    await expect(svc.appointments.createAppointment(sales, helpers.appointmentPayload({ technicianIds: [tech.id] }))).rejects.toMatchObject({ code: "SCHEDULING_CONFLICT" });
    const edited = await svc.appointments.updateAppointment(sales, a.id, helpers.appointmentPayload({ technicianIds: [tech.id], totalPrice: 1200, version: a.version }));
    expect(edited.version).toBe(a.version + 1);
    expect(await svc.db.prisma.auditLog.count({ where: { appointmentId: a.id } })).toBeGreaterThan(0);

    const day = new Date().toISOString().slice(0, 10);
    const main = (await svc.warehouses.saveWarehouse(manager, null, { code: "MAIN", nameEn: "Main", nameAr: "الرئيسي", kind: "WAREHOUSE" })).id;
    const cable = (await svc.catalog.saveProduct(manager, null, { sku: "CABLE", nameEn: "Cable", nameAr: "كابل", unitId: "unit-m", purchaseCost: 10, sellingPrice: 20 })).id;
    await svc.documents.createDocument(manager, { type: "RECEIPT", toWarehouseId: main, documentDate: day, lines: [{ productId: cable, quantity: 50 }] }, { post: true });
    const sale = await svc.sales.createSale(sales, { invoiceDate: day, customerName: "Walk-in", warehouseId: main, paymentMethod: "CASH", lines: [{ productId: cable, quantity: 5, unitPrice: 20 }] }, { confirm: true });
    expect(sale.number).toMatch(/^INV-/);
    confirmedSaleId = sale.id;
    const balance = await svc.db.prisma.stockBalance.aggregate({ where: { productId: cable, warehouseId: main }, _sum: { quantity: true } });
    expect(Number(balance._sum.quantity)).toBe(45);
    // The guard trigger still refuses to change a confirmed sale, for this role too.
    await expect(svc.db.prisma.salesInvoice.update({ where: { id: sale.id }, data: { note: "changed" } })).rejects.toThrow(/cannot be changed/);

    const e = await svc.expenses.addExpense(helpers.asCurrent(tech), { amount: 40 });
    expect(e.amount).toBe(40);
    const c = await svc.complaints.openComplaint(sales, a.id, { description: "Runtime role complaint" });
    expect(c.code).toMatch(/^C\d{4}-\d{3}$/);
  });
});

/**
 * Review finding R-1: guard triggers read other tables by name (sales_invoice_lines_guard reads
 * "sales_invoices"). A session's temporary tables are found before ordinary ones, so a session that
 * may create temporary tables could shadow "sales_invoices" with a fake DRAFT row and change a
 * confirmed invoice. The runtime role may not create temporary tables, and the guard functions
 * search public before pg_temp, so neither the runtime role nor any other role can do this.
 */
describe("R-1: temporary tables cannot shadow the tables the guard triggers read", () => {
  /** The original exploit: a fake DRAFT invoice in a temporary "sales_invoices", then change the confirmed invoice's lines. */
  const exploit = (db: { $transaction: typeof helpers.prisma.$transaction }) =>
    db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE sales_invoices (id text, status "SalesInvoiceStatus") ON COMMIT DROP`);
      await tx.$executeRawUnsafe(`INSERT INTO sales_invoices (id, status) VALUES ($1, 'DRAFT')`, confirmedSaleId);
      return tx.$executeRawUnsafe(`UPDATE sales_invoice_lines SET "unitCost" = 0 WHERE "invoiceId" = $1`, confirmedSaleId);
    });
  const lineCosts = async () =>
    (await helpers.prisma.salesInvoiceLine.findMany({ where: { invoiceId: confirmedSaleId }, select: { unitCost: true } })).map((l) => String(l.unitCost));

  it("the runtime role cannot create temporary tables", async () => {
    await expect(svc.db.prisma.$executeRawUnsafe(`CREATE TEMP TABLE pr1_probe (x int)`)).rejects.toThrow(/permission denied/i);
    const [p] = await svc.db.prisma.$queryRawUnsafe<{ temp: boolean }[]>(`SELECT has_database_privilege(current_database(), 'TEMPORARY') AS temp`);
    expect(p!.temp).toBe(false);
  });

  it("the original exploit fails for the runtime role, and the confirmed invoice is unchanged", async () => {
    expect(confirmedSaleId).toBeTruthy();
    const before = await lineCosts();
    expect(before.every((c) => c !== "0")).toBe(true);
    await expect(exploit(svc.db.prisma)).rejects.toThrow(/permission denied/i);
    expect(await lineCosts()).toEqual(before);
  });

  it("even a role that may create temporary tables cannot fool the guard: it still reads the real table", async () => {
    const before = await lineCosts();
    // The bootstrap/owner connection can create temporary tables; the guard must ignore them.
    await expect(exploit(helpers.prisma)).rejects.toThrow(/lines of a confirmed or cancelled invoice cannot change/);
    expect(await lineCosts()).toEqual(before);
  });
});
