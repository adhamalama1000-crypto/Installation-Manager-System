import type { Role, User } from "@prisma/client";
import { prisma } from "@/server/db";
import { scopesFor } from "@/lib/permission-registry";
import { permissionsFor } from "@/lib/permissions";
import type { CurrentUser } from "@/server/auth/session";
import { DEFAULT_SETTINGS } from "@/server/services/settings";
import type { SettingsValues } from "@/lib/validation";
import { assertConnectedToTestDatabase } from "./test-database-guard";

export { prisma };

let checkedConnection = false;

export async function resetDb() {
  // Second check, on the live connection, right before wiping it (tests/test-database-guard.ts).
  if (!checkedConnection) {
    await assertConnectedToTestDatabase(prisma);
    checkedConnection = true;
  }
  // audit_logs refuses TRUNCATE unless the transaction allows it explicitly (test database only).
  await prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT set_config('ims.allow_audit_truncate', 'on', true)`);
    await tx.$executeRawUnsafe(
    `TRUNCATE TABLE teams, deduction_entries, violation_events, violations, penalty_rules, work_reviews, evidence_rules, attendance_reviews, work_locations, sales_invoice_lines, sales_invoices, suppliers, product_images, stocktake_lines, product_serials, inventory_movements, stock_document_lines, stock_documents, stocktakes, document_sequences,
      stock_balances, warehouse_bins, warehouses, products, brands, catalog_categories, slot_holds, transport_expenses, alerts_sent, technician_positions, check_ins, maintenance_calls, complaints, attachments, notifications, audit_logs, stock_movements, stock_items, product_models, cash_custody, technician_leaves, appointment_technicians, appointments, customer_locations, customers,
      password_tokens, sessions, login_attempts, auth_rate_limits, settings, appointment_statuses, users RESTART IDENTITY CASCADE`,
    );
  });
}

export async function seedStatuses() {
  const defs = [
    { name: "Scheduled", nameAr: "مجدول", kind: "SCHEDULED", color: "#2563EB", blocksSchedule: true, isDefault: true },
    { name: "In Progress", nameAr: "قيد التنفيذ", kind: "IN_PROGRESS", color: "#CA8A04", blocksSchedule: true },
    { name: "Completed", nameAr: "تم التنفيذ", kind: "COMPLETED", color: "#059669", blocksSchedule: true },
    { name: "Postponed/Rescheduled", nameAr: "مؤجل / ميعاد جديد", kind: "POSTPONED", color: "#7C3AED", blocksSchedule: true },
    { name: "Cancelled", nameAr: "ملغي", kind: "CANCELLED", color: "#6B7280", blocksSchedule: false },
    { name: "Unable to Complete", nameAr: "تعذّر التنفيذ", kind: "UNABLE_TO_COMPLETE", color: "#DC2626", blocksSchedule: true },
    { name: "Needs another visit", nameAr: "محتاج زيارة أخرى", kind: "NEEDS_REVISIT", color: "#EA580C", blocksSchedule: true },
  ] as const;
  const out: Record<string, string> = {};
  for (const [i, d] of defs.entries()) {
    const s = await prisma.appointmentStatus.create({ data: { ...d, isDefault: "isDefault" in d, sortOrder: i } });
    out[d.kind] = s.id;
  }
  return out as Record<(typeof defs)[number]["kind"], string>;
}

let counter = 0;
export async function makeUser(role: Role, overrides: Partial<User> = {}): Promise<User> {
  counter++;
  return prisma.user.create({
    data: {
      name: overrides.name ?? `${role.toLowerCase()} ${counter}`,
      email: overrides.email ?? `${role.toLowerCase()}${counter}@test.local`,
      role,
      isActive: overrides.isActive ?? true,
      color: overrides.color ?? (role === "SALES" ? "#2563EB" : null),
      viewerPermissions: overrides.viewerPermissions ?? [],
      passwordHash: overrides.passwordHash ?? null,
    },
  });
}

/** The user as the services see them; English by default so messages in assertions are stable. */
export function asCurrent(user: User, settings: Partial<SettingsValues> = {}, locale: "ar" | "en" = "en"): CurrentUser {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const permissions = permissionsFor(user, s);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    color: user.color,
    isActive: user.isActive,
    viewerPermissions: user.viewerPermissions,
    permissions: [...permissions],
    // The same computation as the session (src/server/auth/session.ts).
    scopes: scopesFor({ role: user.role, permissions }, user.dataScopes),
    teamId: user.teamId,
    settings: s,
    sessionId: "test",
    locale,
  };
}

/** A valid appointment payload; tweak with overrides. Times are in the company timezone. */
export function appointmentPayload(overrides: Record<string, unknown> = {}) {
  return {
    customer: { name: "Test Customer", phone: "+20 100 123 4567", secondaryPhone: "" },
    location: {
      area: "New Cairo",
      streetAddress: "12 Road 90",
      building: "Mivida",
      apartment: "14B",
      floor: "3",
      accessInstructions: "Gate 2",
      mapUrl: "https://maps.app.goo.gl/abc123",
      latitude: "",
      longitude: "",
    },
    productCategory: "SMART_LOCK",
    brand: "Yale",
    model: "Linus L2",
    description: "Front door lock",
    requiredEquipment: "Drill",
    additionalNotes: "Bring shoe covers",
    internalNotes: "Deposit paid",
    date: "2030-03-10",
    startTime: "10:00",
    durationMinutes: 120,
    technicianIds: [] as string[],
    ...overrides,
  };
}
