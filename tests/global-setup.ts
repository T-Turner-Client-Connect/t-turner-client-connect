import { PrismaClient } from "@prisma/client";

/**
 * One test run per test database at a time. Every test file resets the database, so two runs
 * sharing one (for example a second suite started before the first finished) wipe each other's data
 * and deadlock. The run holds a Postgres advisory lock on its database for its whole length; a second
 * run against the same database waits for it (or stops after the wait limit) instead of overlapping.
 * Runs on different databases (the two shards) don't wait for each other.
 *
 * Also refuses any database that isn't a local test database: the suite deletes everything in it.
 */
const LOCK_KEY = 727_202_612; // any fixed number: "the test suite is running on this database"
const WAIT_MS = Number(process.env.TEST_DB_LOCK_WAIT_MS ?? 30 * 60_000);

let client: PrismaClient | null = null;

export async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgresql://crm:crm@localhost:5432/crm_test";
  const u = new URL(url);
  if (!["localhost", "127.0.0.1", "postgres", "db"].includes(u.hostname)) {
    const msg = `Refusing to run the test suite against ${u.hostname}: tests delete every record, so only a local test database is allowed.`;
    console.error(msg);
    throw new Error(msg);
  }
  client = new PrismaClient({ datasources: { db: { url } } });
  const started = Date.now();
  let told = false;
  for (;;) {
    const [{ locked }] = await client.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_lock(${LOCK_KEY}) AS locked`;
    if (locked) return;
    if (!told) { console.warn(`Another test run is using ${u.pathname.slice(1)}; waiting for it to finish…`); told = true; }
    if (Date.now() - started > WAIT_MS) {
      const msg = `Another test run held ${u.pathname.slice(1)} for over ${Math.round(WAIT_MS / 60_000)} minutes; not starting a second one on the same database.`;
      console.error(msg);
      throw new Error(msg);
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
}

export async function teardown() {
  if (!client) return;
  await client.$queryRaw`SELECT pg_advisory_unlock(${LOCK_KEY})`.catch(() => null);
  await client.$disconnect();
  client = null;
}
