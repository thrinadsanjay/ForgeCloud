import { PrismaClient } from "@prisma/client";

/**
 * A short, data-free description of a Prisma error. Prisma's own message for
 * an invalid call repeats the whole call with its arguments: SSH private
 * keys, S3 secrets, password hashes. Keep only the "Invalid `prisma.x.y()`
 * invocation" line and the reason at the end.
 */
export function describeDbError(err) {
  const raw = String(err?.message ?? err ?? "");
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const call = lines.find((l) => /^Invalid `.+` invocation/.test(l));
  // The reason is the last paragraph; on a short message that is the message.
  const paragraphs = raw.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  let reason = paragraphs[paragraphs.length - 1] || "";
  if (reason === call || /^[{[]/.test(reason)) reason = "";
  reason = reason.replace(/\s+/g, " ").slice(0, 300);
  const code = err?.code ? `${err.code}: ` : "";
  const text = [call?.replace(/:$/, ""), reason].filter(Boolean).join(": ");
  return `${code}${text || err?.name || "database error"}`;
}

const base = new PrismaClient();

// Every model call goes through here, so a failure that ends up in a log, an
// audit entry or an API error response never carries the call's data.
export const prisma = base.$extends({
  query: {
    $allModels: {
      async $allOperations({ args, query }) {
        try {
          return await query(args);
        } catch (err) {
          if (err && typeof err === "object" && typeof err.message === "string") {
            try {
              err.message = describeDbError(err);
              if (typeof err.stack === "string") {
                // Keep the call frames, drop the message Prisma copied into the stack.
                const frames = err.stack.split("\n").filter((l) => /^\s+at /.test(l));
                err.stack = [`${err.name}: ${err.message}`, ...frames].join("\n");
              }
            } catch { /* read-only message: leave it */ }
          }
          throw err;
        }
      },
    },
  },
});

let connected = false;

export async function connectDb() {
  if (connected) return;
  await prisma.$connect();
  connected = true;
}

export function fireAndForget(promise, label) {
  Promise.resolve(promise).catch((err) => {
    console.error(`[db] ${label} persist failed: ${describeDbError(err)}`);
  });
}
