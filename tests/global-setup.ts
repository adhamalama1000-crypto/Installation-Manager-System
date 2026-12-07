import { execSync } from "node:child_process";
import { testDatabaseUrl } from "./load-env";

export default function setup() {
  // The safety guard runs first: nothing (not even `prisma migrate deploy`) touches a database it refuses.
  let url: string;
  try {
    url = testDatabaseUrl();
  } catch (e) {
    // Vitest does not always print errors thrown here, so say why the run stops.
    console.error(`\nTest database refused: ${(e as Error).message}\n`);
    throw e;
  }
  execSync("npx prisma migrate deploy", { stdio: "inherit", env: { ...process.env, DATABASE_URL: url } });
}
