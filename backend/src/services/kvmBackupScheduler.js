import { prisma, fireAndForget } from "../db/client.js";
import { runBackup, activity, syncBackupsOffsite, BACKUP_MODES, DEFAULT_FULL_EVERY } from "../providers/kvm/kvmBackup.js";
import { parseKvmRef, resourceLabel } from "../providers/refs.js";
import { getKvmHost } from "../providers/kvm/kvmHostStore.js";
import { nextRun, parseSchedule } from "./backupSchedule.js";
import { getOwner } from "./ownershipStore.js";
import { notifyAdmins, notifyUser } from "./notificationStore.js";
import { logAudit } from "./auditService.js";

// Scheduled KVM backups. Proxmox runs its own vzdump schedules; for KVM hosts
// Nexus Forge keeps the schedule (KvmBackupJob) and starts the backups itself.
// One backup at a time per host (the queue lives in kvmBackup.js).

const jobs = new Map(); // vmid -> job
const lastRuns = new Map(); // vmid -> { at, status, error, id, trigger } for runs with or without a job
const lastOffsite = new Map(); // vmid -> { at, status, error, target, uploaded, pruned }
const TICK_MS = 60_000;
let timer = null;

function rowToJob(row) {
  return {
    vmid: row.vmid,
    enabled: row.enabled !== false,
    schedule: row.schedule,
    mode: row.mode || "snapshot",
    keepLast: row.keepLast || 3,
    incremental: !!row.incremental,
    fullEvery: row.fullEvery || DEFAULT_FULL_EVERY,
    nextRunAt: row.nextRunAt ? new Date(row.nextRunAt).toISOString() : null,
    lastRunAt: row.lastRunAt ? new Date(row.lastRunAt).toISOString() : null,
    lastStatus: row.lastStatus || "",
    lastError: row.lastError || "",
    createdBy: row.createdBy || "",
  };
}

function persist(job) {
  const data = {
    enabled: job.enabled,
    schedule: job.schedule,
    mode: job.mode,
    keepLast: job.keepLast,
    incremental: !!job.incremental,
    fullEvery: job.fullEvery || DEFAULT_FULL_EVERY,
    nextRunAt: job.nextRunAt ? new Date(job.nextRunAt) : null,
    lastRunAt: job.lastRunAt ? new Date(job.lastRunAt) : null,
    lastStatus: job.lastStatus || "",
    lastError: String(job.lastError || "").slice(0, 2000),
    createdBy: job.createdBy || "",
  };
  fireAndForget(prisma.kvmBackupJob.upsert({ where: { vmid: job.vmid }, create: { vmid: job.vmid, ...data }, update: data }), "kvm-backup-job");
}

export async function hydrateKvmBackupJobs() {
  const rows = await prisma.kvmBackupJob.findMany();
  jobs.clear();
  for (const row of rows) jobs.set(row.vmid, rowToJob(row));
}

export function getKvmBackupJob(vmid) {
  return jobs.get(String(vmid)) || null;
}

export function listKvmBackupJobs() {
  return [...jobs.values()];
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/** Create or update a guest's schedule. */
export function checkFullEvery(fullEvery) {
  const n = Number(fullEvery ?? DEFAULT_FULL_EVERY);
  if (!Number.isInteger(n) || n < 1 || n > 60) throw badRequest("fullEvery must be between 1 and 60");
  return n;
}

export function saveKvmBackupJob(vmid, {
  enabled = true, schedule, mode = "snapshot", keepLast = 3, incremental = false, fullEvery = DEFAULT_FULL_EVERY, actor = "",
}) {
  if (!parseSchedule(schedule)) throw badRequest('schedule must be "HH:MM" (daily) or "mon HH:MM" (weekly)');
  if (!BACKUP_MODES.includes(mode)) throw badRequest("mode must be snapshot, suspend or stop");
  const keep = Number(keepLast);
  if (!Number.isInteger(keep) || keep < 1 || keep > 365) throw badRequest("keepLast must be between 1 and 365");
  const full = checkFullEvery(fullEvery);
  const key = String(vmid);
  const prev = jobs.get(key);
  const job = {
    ...(prev || { lastRunAt: null, lastStatus: "", lastError: "", createdBy: actor }),
    vmid: key,
    enabled: !!enabled,
    schedule: String(schedule).trim().toLowerCase(),
    mode,
    keepLast: keep,
    incremental: !!incremental,
    fullEvery: full,
  };
  job.nextRunAt = job.enabled ? nextRun(job.schedule)?.toISOString() || null : null;
  jobs.set(key, job);
  persist(job);
  return job;
}

/** Move a guest's schedule and last-run records to its new id after a migration. */
export function renameKvmBackupJob(fromId, toId) {
  const from = String(fromId);
  const to = String(toId);
  if (from === to) return false;
  for (const map of [lastRuns, lastOffsite]) {
    if (map.has(from)) {
      map.set(to, map.get(from));
      map.delete(from);
    }
  }
  const job = jobs.get(from);
  if (!job) return false;
  jobs.delete(from);
  jobs.set(to, { ...job, vmid: to });
  fireAndForget(prisma.$transaction([
    prisma.kvmBackupJob.deleteMany({ where: { vmid: to } }),
    prisma.kvmBackupJob.update({ where: { vmid: from }, data: { vmid: to } }),
  ]), "kvm-backup-job-rename");
  return true;
}

export function deleteKvmBackupJob(vmid) {
  const key = String(vmid);
  if (!jobs.has(key)) return false;
  jobs.delete(key);
  fireAndForget(prisma.kvmBackupJob.delete({ where: { vmid: key } }), "kvm-backup-job-delete");
  return true;
}

/** Last run (scheduled or manual) and what is running now. */
export function kvmBackupStatus(vmid) {
  const key = String(vmid);
  return { running: activity(key), lastRun: lastRuns.get(key) || null, lastOffsite: lastOffsite.get(key) || null };
}

function recordOffsite(vmid, result, trigger) {
  if (!result) return;
  const rec = {
    at: new Date().toISOString(),
    status: result.error ? "failed" : "ok",
    error: result.error || "",
    target: result.target || "",
    uploaded: result.uploaded || [],
    pruned: result.pruned || [],
  };
  lastOffsite.set(String(vmid), rec);
  // The backup itself is fine on the host; only the off-site copy failed.
  if (result.error) notifyFailure(vmid, `${rec.target ? `target "${rec.target}": ` : ""}${result.error}`, trigger, "off-site copy");
}

/** Copy a guest's backups to its host's off-site target in the background. */
export function startOffsiteSync(vmid, { actor = null } = {}) {
  const key = String(vmid);
  const cur = activity(key);
  if (cur) throw Object.assign(new Error(`${/^[aeiou]/i.test(cur.kind) ? "An" : "A"} ${cur.kind} of this guest is already ${cur.state || "running"}`), { status: 409 });
  const who = actor || { username: "system", role: "system" };
  const p = syncBackupsOffsite({ vmid: key });
  return p.then(
    (result) => {
      recordOffsite(key, result, "manual");
      logAudit({ actor: who, action: "vm.backup.offsite", target: resourceLabel(key), status: "success", detail: { uploaded: result?.uploaded, pruned: result?.pruned } });
      return result;
    },
    (err) => {
      recordOffsite(key, { error: err.message }, "manual");
      logAudit({ actor: who, action: "vm.backup.offsite", target: resourceLabel(key), status: "failure", detail: { error: err.message } });
      return null;
    },
  );
}

function notifyFailure(vmid, error, trigger, what = "backup") {
  const owner = getOwner(vmid);
  const name = owner?.hostname || resourceLabel(vmid);
  const payload = {
    type: "error",
    title: `${what[0].toUpperCase()}${what.slice(1)} of ${name} failed`,
    message: `The ${trigger} ${what} of ${name} (${resourceLabel(vmid)}) failed: ${error}`,
    link: "/resources",
    meta: { vmid, category: "operations" },
  };
  notifyAdmins(payload);
  if (owner?.username) notifyUser(owner.username, payload);
}

/**
 * Start a backup in the background. Throws at once (status 409/400) if the
 * guest is busy or cannot be backed up; otherwise returns a promise that
 * settles when the backup is done. Results land in kvmBackupStatus() and
 * the job row, and failures notify the owner and the admins.
 */
export function startKvmBackup(vmid, {
  mode, keepLast = null, incremental = false, fullEvery = DEFAULT_FULL_EVERY, trigger = "manual", actor = null,
}) {
  const key = String(vmid);
  const cur = activity(key);
  if (cur) throw Object.assign(new Error(`${/^[aeiou]/i.test(cur.kind) ? "An" : "A"} ${cur.kind} of this guest is already ${cur.state || "running"}`), { status: 409 });
  if (!BACKUP_MODES.includes(mode)) throw badRequest("mode must be snapshot, suspend or stop");
  const host = getKvmHost(parseKvmRef(key).hostId);
  if (!host?.backupDir) throw Object.assign(new Error("This KVM host has no backup directory. Set one under Admin → KVM hosts."), { status: 409 });
  const job = jobs.get(key);
  const who = actor || { username: "system", role: "system" };
  const record = (rec) => {
    lastRuns.set(key, rec);
    if (job) {
      Object.assign(job, { lastRunAt: rec.at, lastStatus: rec.status, lastError: rec.error });
      persist(job);
    }
  };
  return runBackup({ vmid: key, mode, keepLast, incremental, fullEvery }).then(
    (manifest) => {
      record({ at: new Date().toISOString(), status: "ok", error: "", id: manifest.id, kind: manifest.kind, trigger });
      recordOffsite(key, manifest.offsite, trigger);
      logAudit({ actor: who, action: "vm.backup.done", target: resourceLabel(key), status: "success", detail: { id: manifest.id, mode, kind: manifest.kind, parent: manifest.parent, trigger, sizeBytes: manifest.sizeBytes } });
      return manifest;
    },
    (err) => {
      record({ at: new Date().toISOString(), status: "failed", error: err.message, id: null, trigger });
      logAudit({ actor: who, action: "vm.backup.done", target: resourceLabel(key), status: "failure", detail: { mode, trigger, error: err.message } });
      notifyFailure(key, err.message, trigger);
      return null;
    },
  );
}

async function tick(now = new Date()) {
  for (const job of jobs.values()) {
    if (!job.enabled || !job.nextRunAt || new Date(job.nextRunAt) > now) continue;
    // Next slot first, so a slow or failing run is not retried every minute.
    job.nextRunAt = nextRun(job.schedule, now)?.toISOString() || null;
    persist(job);
    let host = null;
    try {
      host = getKvmHost(parseKvmRef(job.vmid).hostId);
    } catch {
      host = null;
    }
    if (!host) {
      Object.assign(job, { enabled: false, lastRunAt: now.toISOString(), lastStatus: "failed", lastError: "The KVM host is no longer registered; schedule disabled" });
      persist(job);
      continue;
    }
    let done;
    try {
      done = startKvmBackup(job.vmid, { mode: job.mode, keepLast: job.keepLast, incremental: job.incremental, fullEvery: job.fullEvery, trigger: "scheduled" });
    } catch (err) {
      if (err.status !== 409 || !/backup directory/.test(err.message)) continue; // busy: skip this slot
      Object.assign(job, { lastRunAt: now.toISOString(), lastStatus: "failed", lastError: err.message });
      persist(job);
      continue;
    }
    done.then(() => {
      if (job.lastStatus === "failed" && /domain not found|failed to get domain|no domain with matching/i.test(job.lastError)) {
        Object.assign(job, { enabled: false, lastError: `${job.lastError} (the guest no longer exists; schedule disabled)` });
        persist(job);
      }
    });
  }
}

export function startKvmBackupScheduler() {
  if (timer) return;
  timer = setInterval(() => tick().catch((e) => console.warn(`[kvm-backup] scheduler: ${e.message}`)), TICK_MS);
  timer.unref?.();
  console.log(`KVM backup scheduler running (every ${TICK_MS / 1000}s, ${jobs.size} schedule(s))`);
}

export const _test = { tick, jobs };
