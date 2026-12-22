import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolveJwtSecret } from "../src/services/authService.js";
import { firstAdminPassword } from "../src/services/userStore.js";
import { describeDbError } from "../src/db/client.js";

const quiet = { warn: () => {} };

test("JWT secret: production refuses a missing or placeholder secret", () => {
  assert.throws(() => resolveJwtSecret({ NODE_ENV: "production" }, quiet), /JWT_SECRET is not set/);
  assert.throws(() => resolveJwtSecret({ NODE_ENV: "production", JWT_SECRET: "dev-insecure-secret-change-me" }, quiet), /placeholder/);
  assert.throws(() => resolveJwtSecret({ NODE_ENV: "production", JWT_SECRET: "  " }, quiet), /not set/);
  const good = "a".repeat(64);
  assert.equal(resolveJwtSecret({ NODE_ENV: "production", JWT_SECRET: good }, quiet), good);
});

test("JWT secret: development gets a random key, never a fixed one", () => {
  const a = resolveJwtSecret({}, quiet);
  const b = resolveJwtSecret({}, quiet);
  assert.equal(a.length, 64);
  assert.notEqual(a, b);
});

test("first admin password: production needs a real one, development generates one", () => {
  assert.throws(() => firstAdminPassword({ NODE_ENV: "production" }, quiet), /NEXUS_FORGE_ADMIN_PASSWORD is not set/);
  assert.throws(() => firstAdminPassword({ NODE_ENV: "production", NEXUS_FORGE_ADMIN_PASSWORD: "admin123" }, quiet), /well-known/);
  assert.equal(firstAdminPassword({ NODE_ENV: "production", NEXUS_FORGE_ADMIN_PASSWORD: "S3cure-first-pass" }, quiet), "S3cure-first-pass");
  assert.equal(firstAdminPassword({ NODE_ENV: "production", SSP_ADMIN_PASSWORD: "legacy-strong-pass" }, quiet), "legacy-strong-pass");
  let printed = "";
  const generated = firstAdminPassword({}, { warn: (m) => { printed = m; } });
  assert.ok(generated.length >= 16 && generated !== "admin123");
  assert.ok(printed.includes(generated), "the generated password is shown once");
});

test("database errors: the call's data never reaches the message", () => {
  const prismaValidation = [
    "",
    "Invalid `prisma.kvmHost.upsert()` invocation:",
    "",
    "{",
    "  where: { id: \"x\" },",
    "  create: { sshPrivateKey: \"-----BEGIN OPENSSH PRIVATE KEY-----SECRET\" }",
    "}",
    "",
    "Argument `name` is missing.",
  ].join("\n");
  const out = describeDbError({ message: prismaValidation, name: "PrismaClientValidationError" });
  assert.equal(out, "Invalid `prisma.kvmHost.upsert()` invocation: Argument `name` is missing.");
  assert.ok(!out.includes("SECRET"));
  assert.equal(
    describeDbError({ code: "P2002", message: "\nInvalid `prisma.notification.create()` invocation:\n\n\nUnique constraint failed on the fields: (`id`)" }),
    "P2002: Invalid `prisma.notification.create()` invocation: Unique constraint failed on the fields: (`id`)",
  );
  // A dump with no reason after it is dropped, not printed.
  assert.ok(!describeDbError({ message: "Invalid `prisma.a.b()` invocation:\n\n{ secret: \"SECRET\" }" }).includes("SECRET"));
  assert.equal(describeDbError(new Error("connection refused")), "connection refused");
});

test("inbound webhooks are mounted before routers that require a bearer token on all of /api", () => {
  const server = fs.readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  const at = (needle) => {
    const i = server.indexOf(needle);
    assert.ok(i >= 0, `${needle} is mounted`);
    return i;
  };
  const integrations = at('app.use("/api/integrations", integrationRoutes)');
  for (const blanket of ["apiRoutes", "chatRoutes", "resourceRoutes", "infraStatusRoutes", "k3sRoutes", "notificationRoutes"]) {
    assert.ok(integrations < at(`app.use("/api", ${blanket})`), `integrations before ${blanket}`);
  }
});
