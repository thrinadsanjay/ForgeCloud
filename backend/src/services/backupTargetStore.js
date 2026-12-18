import { nanoid } from "nanoid";
import {
  S3Client, HeadBucketCommand, PutObjectCommand, DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { prisma, fireAndForget } from "../db/client.js";

// Off-site backup targets: S3-compatible object storage (AWS S3, MinIO, Ceph
// RGW, Backblaze B2, Wasabi, ...). A KVM host can copy its backup sets to one
// target. Kept in memory (hydrated at boot), persisted to BackupTarget.

const targets = new Map();

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/;
const REGION_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
// S3 bucket naming rules (lower case, 3-63, no leading/trailing dot or dash).
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const KEY_ID_RE = /^[A-Za-z0-9+/=._-]{3,128}$/;
const PREFIX_SEGMENT_RE = /^[A-Za-z0-9._-]{1,64}$/;

function rowToTarget(row) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind || "s3",
    endpoint: row.endpoint || "",
    region: row.region || "us-east-1",
    bucket: row.bucket,
    prefix: row.prefix || "",
    accessKeyId: row.accessKeyId || "",
    secretAccessKey: row.secretAccessKey || "",
    forcePathStyle: row.forcePathStyle !== false,
    keepLast: row.keepLast || 14,
    enabled: row.enabled !== false,
    createdAt: row.createdAt?.toISOString?.() || row.createdAt,
    updatedAt: row.updatedAt?.toISOString?.() || row.updatedAt,
  };
}

export async function hydrateBackupTargets() {
  const rows = await prisma.backupTarget.findMany();
  targets.clear();
  for (const row of rows) targets.set(row.id, rowToTarget(row));
}

function persist(t) {
  const data = {
    name: t.name,
    kind: t.kind,
    endpoint: t.endpoint,
    region: t.region,
    bucket: t.bucket,
    prefix: t.prefix,
    accessKeyId: t.accessKeyId,
    secretAccessKey: t.secretAccessKey,
    forcePathStyle: t.forcePathStyle,
    keepLast: t.keepLast,
    enabled: t.enabled,
  };
  fireAndForget(
    prisma.backupTarget.upsert({ where: { id: t.id }, create: { id: t.id, ...data, createdAt: new Date(t.createdAt) }, update: data }),
    "backup-target",
  );
}

/** Public view: never exposes the secret key. */
export function sanitizeBackupTarget(t) {
  if (!t) return null;
  const { secretAccessKey, ...rest } = t;
  return { ...rest, hasSecret: !!secretAccessKey };
}

export function listBackupTargets() {
  return [...targets.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Full record including the secret: server-side use only. */
export function getBackupTarget(id) {
  return id ? targets.get(String(id)) || null : null;
}

function badRequest(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

/** "a/b/" -> "a/b"; rejects ".." and odd characters. Empty is allowed. */
export function normalizePrefix(input) {
  const parts = String(input || "").split("/").filter(Boolean);
  for (const p of parts) {
    if (p === "." || p === ".." || !PREFIX_SEGMENT_RE.test(p)) {
      throw badRequest("Prefix: path segments of letters, digits, '.', '_' or '-' separated by '/'");
    }
  }
  if (parts.join("/").length > 200) throw badRequest("Prefix is too long");
  return parts.join("/");
}

export function normalizeEndpoint(input) {
  const raw = String(input || "").trim();
  if (!raw) return ""; // AWS S3
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest("Endpoint must be a URL such as https://s3.example.com");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw badRequest("Endpoint must be an http(s) URL without credentials or query");
  }
  return url.toString().replace(/\/+$/, "");
}

export function validateBackupTarget(input, { partial = false } = {}) {
  const out = {};
  const has = (k) => input[k] !== undefined;
  if (!partial || has("name")) {
    const name = String(input.name || "").trim();
    if (!NAME_RE.test(name)) throw badRequest("Name: 1-63 letters, digits, spaces, '.', '_' or '-'");
    out.name = name;
  }
  if (has("endpoint")) out.endpoint = normalizeEndpoint(input.endpoint);
  if (has("region")) {
    const r = String(input.region || "").trim() || "us-east-1";
    if (!REGION_RE.test(r)) throw badRequest("Region looks wrong (for example us-east-1)");
    out.region = r;
  }
  if (!partial || has("bucket")) {
    const b = String(input.bucket || "").trim();
    if (!BUCKET_RE.test(b) || b.includes("..")) throw badRequest("Bucket must be a valid S3 bucket name (lower case)");
    out.bucket = b;
  }
  if (has("prefix")) out.prefix = normalizePrefix(input.prefix);
  if (!partial || has("accessKeyId")) {
    const k = String(input.accessKeyId || "").trim();
    if (!KEY_ID_RE.test(k)) throw badRequest("Access key ID looks wrong");
    out.accessKeyId = k;
  }
  if (has("secretAccessKey")) {
    const s = String(input.secretAccessKey || "").trim();
    if (s.length > 256) throw badRequest("Secret key is too long");
    if (s) out.secretAccessKey = s; // blank on update keeps the stored one
  }
  if (has("forcePathStyle")) out.forcePathStyle = !!input.forcePathStyle;
  if (has("keepLast")) {
    const n = Number(input.keepLast);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw badRequest("Keep last must be between 1 and 365");
    out.keepLast = n;
  }
  if (has("enabled")) out.enabled = !!input.enabled;
  return out;
}

export function createBackupTarget(input) {
  const v = validateBackupTarget(input);
  if (!v.secretAccessKey) throw badRequest("A secret key is required");
  const now = new Date().toISOString();
  const t = {
    id: nanoid(10).replace(/[^A-Za-z0-9]/g, "x"),
    kind: "s3",
    endpoint: "",
    region: "us-east-1",
    prefix: "nexus-forge",
    forcePathStyle: true,
    keepLast: 14,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...v,
  };
  targets.set(t.id, t);
  persist(t);
  return t;
}

export function updateBackupTarget(id, input) {
  const t = targets.get(String(id));
  if (!t) throw badRequest("Backup target not found", 404);
  Object.assign(t, validateBackupTarget(input, { partial: true }), { updatedAt: new Date().toISOString() });
  persist(t);
  return t;
}

export function deleteBackupTarget(id) {
  const t = targets.get(String(id));
  if (!t) return false;
  targets.delete(t.id);
  fireAndForget(prisma.backupTarget.delete({ where: { id: t.id } }), "backup-target-delete");
  return true;
}

const clients = new Map(); // target id -> { key, client }

/** S3 client for a target, reused while its settings do not change. */
export function s3ClientFor(t) {
  const key = JSON.stringify([t.endpoint, t.region, t.accessKeyId, t.secretAccessKey, t.forcePathStyle]);
  const cached = clients.get(t.id);
  if (cached?.key === key) return cached.client;
  cached?.client.destroy();
  const client = new S3Client({
    region: t.region,
    endpoint: t.endpoint || undefined,
    forcePathStyle: !!t.forcePathStyle,
    credentials: { accessKeyId: t.accessKeyId, secretAccessKey: t.secretAccessKey },
    // Some S3-compatible stores reject the newer default checksums.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    // Fail instead of hanging on an unreachable endpoint or a dead transfer.
    requestHandler: { connectionTimeout: 15_000, requestTimeout: 120_000 },
  });
  clients.set(t.id, { key, client });
  return client;
}

/** Object key under the target's prefix. */
export function targetKey(t, ...parts) {
  return [t.prefix, ...parts].filter(Boolean).join("/");
}

/** Reach the bucket and write, then delete, a small probe object. */
export async function testBackupTarget(t) {
  const s3 = s3ClientFor(t);
  const started = Date.now();
  try {
    await s3.send(new HeadBucketCommand({ Bucket: t.bucket }));
    const Key = targetKey(t, ".nexus-forge-probe");
    await s3.send(new PutObjectCommand({ Bucket: t.bucket, Key, Body: `probe ${new Date().toISOString()}\n` }));
    await s3.send(new DeleteObjectCommand({ Bucket: t.bucket, Key }));
  } catch (err) {
    const status = err.$metadata?.httpStatusCode;
    const why = err.name === "NotFound" || status === 404 ? "bucket not found"
      : status === 403 ? "access denied (check the keys and the bucket policy)"
        : err.message || err.name;
    throw badRequest(`Cannot use bucket "${t.bucket}": ${why}`, 502);
  }
  return { ok: true, ms: Date.now() - started };
}
