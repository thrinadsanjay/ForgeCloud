import { prisma } from "./client.js";

// Changes that `prisma db push` cannot make without dropping data. Each step is
// idempotent and runs before syncSchema(), so the push afterwards sees a schema
// that already matches and has nothing destructive left to do.

async function columnType(table, column) {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT data_type FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
    table,
    column,
  );
  return rows[0]?.data_type || null;
}

// ResourceOwnership / ResourceExpiry were keyed by an integer Proxmox VMID. They
// now hold a string so KVM guests ("kvm:<hostId>:<uuid>") fit alongside them.
async function resourceKeysToText() {
  for (const table of ["ResourceOwnership", "ResourceExpiry"]) {
    const type = await columnType(table, "vmid");
    if (type && type !== "text") {
      await prisma.$executeRawUnsafe(`ALTER TABLE "${table}" ALTER COLUMN "vmid" TYPE text USING "vmid"::text`);
      console.log(`[db] ${table}.vmid converted to text`);
    }
  }
}

// Settings saved by Forge under FORGE_* names keep working after the rename.
const RENAMED_SETTINGS = {
  ANSIBLE_FORGE_PUBLIC_KEY: "ANSIBLE_NEXUS_FORGE_PUBLIC_KEY",
  ANSIBLE_FORGE_PRIVATE_KEY: "ANSIBLE_NEXUS_FORGE_PRIVATE_KEY",
  ANSIBLE_REMOVE_FORGE_KEY: "ANSIBLE_REMOVE_NEXUS_FORGE_KEY",
  FORGE_PUBLIC_URL: "NEXUS_FORGE_PUBLIC_URL",
};

async function renameLegacySettings() {
  if (!(await columnType("Setting", "key"))) return;
  for (const [from, to] of Object.entries(RENAMED_SETTINGS)) {
    const moved = await prisma.$executeRawUnsafe(
      `UPDATE "Setting" SET key = $2 WHERE key = $1 AND NOT EXISTS (SELECT 1 FROM "Setting" WHERE key = $2)`,
      from,
      to,
    );
    if (moved) console.log(`[db] setting ${from} renamed to ${to}`);
  }
}

export async function runPreSchemaMigrations() {
  await resourceKeysToText();
  await renameLegacySettings();
}
