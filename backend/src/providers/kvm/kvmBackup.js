import crypto from "crypto";
import path from "path";
import { exec, writeFile, openReadStream, writeStream, watchIdle } from "./sshExec.js";
import { getKvmHost, enabledKvmHosts, assertPlaceable } from "./kvmHostStore.js";
import { getBackupTarget } from "../../services/backupTargetStore.js";
import { buildDomainXml, buildVolumeXml, xmlEscape } from "./domainXml.js";
import {
  virsh, kvmContext, readMeta, domState, domStats, sanitizeDomName, waitForState,
  ignoreError, startVm, SEED_TARGETS, parseBlockList, parseNameList, dropCheckpoints, deleteCheckpoint,
} from "./kvmDriver.js";
import { kvmRef } from "../refs.js";
import {
  offsiteTargetFor, remoteListing, forgetRemoteListing, planUploads, uploadSet, downloadSet, deleteRemoteSet,
  targetCatalog, remoteManifest,
} from "./kvmOffsite.js";

// KVM backups (roadmap Phase 2). A backup set is a directory on the host:
//
//   <backupDir>/<domainUuid>/<stamp>/vda.qcow2, vdb.qcow2, ...   full, flattened disk copies
//                                   /domain.xml                  inactive definition
//                                   /backup.json                 manifest, written last
//
// A set without backup.json is incomplete (still running, or interrupted).
// Running guests are copied live with `virsh backup-begin` (push mode, crash-
// consistent, no downtime); stopped guests, and the suspend/stop modes, use
// `qemu-img convert`. Restores copy the disks back into the storage pool.
//
// Incremental backups (opt-in per schedule) use libvirt checkpoints: every live
// backup also creates checkpoint "nf-<set id>", a dirty bitmap in each disk.
// The next live backup copies only the clusters written since then. Its disk
// files are qcow2 overlays whose backing file is the parent set's file
// (../<parent id>/vda.qcow2), so `qemu-img convert` of the newest file reads the
// whole chain. A chain is at most `fullEvery` sets long, then a full set starts
// a new one. Retention never deletes a set that a kept set builds on.

export { parseBlockList };
export const BACKUP_MODES = ["snapshot", "suspend", "stop"];
export const MANIFEST_FORMAT = 1; // later fields (kind, parent, checkpoint, depth) are optional
export const DEFAULT_FULL_EVERY = 7;
const CHECKPOINT_PREFIX = "nf-";
const STAMP_RE = /^\d{8}T\d{6}Z$/;
const TARGET_RE = /^[a-z]{2,3}[a-z]$/;
const LONG = 6 * 60 * 60 * 1000; // copying a large disk can take hours

/** Directory name of a backup set: 20261217T185400Z (UTC). */
export function backupStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function isBackupId(id) {
  return STAMP_RE.test(String(id || ""));
}

function badRequest(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function requireBackupDir(host) {
  if (!host.backupDir) throw badRequest(`KVM host "${host.name}" has no backup directory. Set one under Admin → KVM hosts.`, 409);
  return host.backupDir;
}

function guestDir(host, uuid) {
  return `${requireBackupDir(host)}/${uuid}`;
}

function setDir(host, uuid, id) {
  if (!isBackupId(id)) throw badRequest("Invalid backup id");
  return `${guestDir(host, uuid)}/${id}`;
}

// --- pure helpers (unit-tested) ---------------------------------------------------------

export function checkpointName(id) {
  return `${CHECKPOINT_PREFIX}${id}`;
}

/** The disks a backup copies: file-backed disks, not the cloud-init seed or CD-ROMs. */
export function backupDisks(blocks) {
  return blocks.filter((b) => b.type === "file" && b.device === "disk" && b.source && b.source !== "-"
    && !SEED_TARGETS.has(b.target) && TARGET_RE.test(b.target));
}

/**
 * <domainbackup> for `virsh backup-begin`: listed disks go to dir, all others are
 * skipped. With `incremental` (a checkpoint name) only clusters written since
 * that checkpoint are copied.
 */
export function buildBackupXml(dir, disks, allTargets = [], { incremental = null } = {}) {
  const wanted = new Set(disks.map((d) => d.target));
  return [
    "<domainbackup mode='push'>",
    ...(incremental ? [`  <incremental>${xmlEscape(incremental)}</incremental>`] : []),
    "  <disks>",
    ...disks.map((d) => `    <disk name='${xmlEscape(d.target)}' backup='yes' type='file'><target file='${xmlEscape(`${dir}/${d.target}.qcow2`)}'/><driver type='qcow2'/></disk>`),
    ...allTargets.filter((t) => !wanted.has(t)).map((t) => `    <disk name='${xmlEscape(t)}' backup='no'/>`),
    "  </disks>",
    "</domainbackup>",
    "",
  ].join("\n");
}

/** <domaincheckpoint> created together with a backup: a bitmap on each backed-up disk. */
export function buildCheckpointXml(name, disks, allTargets = []) {
  const wanted = new Set(disks.map((d) => d.target));
  return [
    "<domaincheckpoint>",
    `  <name>${xmlEscape(name)}</name>`,
    "  <disks>",
    ...disks.map((d) => `    <disk name='${xmlEscape(d.target)}' checkpoint='bitmap'/>`),
    ...allTargets.filter((t) => !wanted.has(t)).map((t) => `    <disk name='${xmlEscape(t)}' checkpoint='no'/>`),
    "  </disks>",
    "</domaincheckpoint>",
    "",
  ].join("\n");
}

/**
 * Decide between a full and an incremental backup.
 *   sets:        parsed backup sets of the guest
 *   checkpoints: the guest's checkpoint names, parents first
 *   targets:     the disks to back up now
 * Returns { kind: "full" } or { kind: "incremental", parent, checkpoint, depth }.
 */
export function planBackup({ sets, checkpoints, targets, fullEvery = DEFAULT_FULL_EVERY }) {
  const full = (reason) => ({ kind: "full", reason });
  // By name, not topology: names carry the UTC stamp, while libvirt's
  // topological order says nothing about unrelated checkpoints (one left
  // behind by a crash, for example).
  const ours = checkpoints.filter((c) => c.startsWith(CHECKPOINT_PREFIX)).sort();
  const latest = ours[ours.length - 1];
  if (!latest) return full("no checkpoint yet");
  const parent = sets.find((x) => x.complete && x.checkpoint === latest);
  if (!parent) return full("the backup of the last checkpoint is gone");
  const depth = (parent.depth || 0) + 1;
  if (depth >= Math.max(1, Number(fullEvery) || DEFAULT_FULL_EVERY)) return full("chain is at its full-backup interval");
  const had = new Set((parent.disks || []).map((d) => d.target));
  if (targets.length !== had.size || targets.some((t) => !had.has(t))) return full("the guest's disks changed");
  return { kind: "incremental", parent: parent.id, checkpoint: latest, depth };
}

/** Ids of the sets the given set needs, nearest first (empty for a full set). */
export function ancestors(sets, id) {
  const byId = new Map(sets.map((x) => [x.id, x]));
  const out = [];
  let cur = byId.get(id);
  while (cur?.parent) {
    if (out.includes(cur.parent)) break; // defensive: no cycles
    out.push(cur.parent);
    cur = byId.get(cur.parent);
  }
  return out;
}

/** Ids of complete sets that build on the given set, directly or not. */
export function dependents(sets, id) {
  return sets.filter((x) => x.complete && x.id !== id && ancestors(sets, x.id).includes(id)).map((x) => x.id);
}

/** `virsh domjobinfo` output: { type, operation, error }. */
export function parseJobInfo(text) {
  const get = (label) => new RegExp(`^${label}:\\s*(.+?)\\s*$`, "mi").exec(String(text || ""))?.[1] || "";
  return { type: get("Job type"), operation: get("Operation"), error: get("Error message") };
}

/** Output of LIST_SCRIPT: one entry per set directory, newest first. */
export function parseBackupList(text) {
  const sets = [];
  let cur = null;
  for (const line of String(text || "").split("\n")) {
    if (line.startsWith("@@SET ")) {
      const id = line.slice(6).trim();
      cur = isBackupId(id) ? { id, sizeBytes: null, complete: false } : null;
      if (cur) sets.push(cur);
    } else if (cur && line.startsWith("@@SIZE ")) {
      const n = Number(line.slice(7).trim());
      cur.sizeBytes = Number.isFinite(n) ? n : null;
    } else if (cur && line.startsWith("@@MANIFEST ")) {
      try {
        const m = JSON.parse(line.slice(11));
        Object.assign(cur, {
          complete: true,
          createdAt: m.createdAt || null,
          finishedAt: m.finishedAt || null,
          durationSec: m.durationSec ?? null,
          mode: m.mode || null,
          method: m.method || null,
          wasRunning: !!m.wasRunning,
          hostname: m.hostname || null,
          disks: Array.isArray(m.disks) ? m.disks : [],
          kind: m.kind === "incremental" ? "incremental" : "full",
          parent: m.kind === "incremental" && isBackupId(m.parent) ? m.parent : null,
          checkpoint: m.checkpoint || null,
          depth: Number(m.depth) || 0,
          manifest: m,
        });
      } catch {
        cur.complete = false;
      }
    }
  }
  return sets.sort((a, b) => (a.id < b.id ? 1 : -1));
}

/**
 * Sets to delete for keep-last retention: the newest `keepLast` complete sets
 * stay, with every set they build on. Incomplete sets older than `staleMs` go too.
 */
export function pickPrune(sets, keepLast, { now = Date.now(), staleMs = 6 * 3600 * 1000 } = {}) {
  const complete = sets.filter((s) => s.complete).sort((a, b) => (a.id < b.id ? 1 : -1));
  const keep = new Set();
  for (const s of complete.slice(0, Math.max(1, Number(keepLast) || 1))) {
    keep.add(s.id);
    for (const a of ancestors(sets, s.id)) keep.add(a);
  }
  const doomed = complete.filter((s) => !keep.has(s.id));
  for (const s of sets) {
    if (s.complete) continue;
    const t = Date.parse(s.id.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
    if (Number.isFinite(t) && now - t > staleMs) doomed.push(s);
  }
  return doomed;
}

/**
 * Point disks of an inactive domain XML at new files: { vda: "/new/a.qcow2" }.
 * Drops their backing-chain elements (restored disks are flat).
 */
export function replaceDiskSources(xml, sources) {
  return String(xml).replace(/<disk\b[^>]*>[\s\S]*?<\/disk>/g, (block) => {
    const dev = /<target\b[^>]*\bdev=['"]([^'"]+)['"]/.exec(block)?.[1];
    if (!dev || !sources[dev]) return block;
    return block
      .replace(/<backingStore\b[^>]*\/>/g, "")
      .replace(/<backingStore\b[^>]*>[\s\S]*?<\/backingStore>/g, "")
      .replace(/(<source\b[^>]*\bfile=)(['"])[^'"]*\2/, (_m, pre, q) => `${pre}${q}${xmlEscape(sources[dev])}${q}`);
  });
}

// --- running work, one copy per host at a time -------------------------------------------

const hostQueues = new Map(); // hostId -> promise tail
const busy = new Map(); // uuid -> { kind, startedAt }

function enqueue(hostId, fn) {
  const tail = hostQueues.get(hostId) || Promise.resolve();
  const run = tail.catch(() => {}).then(fn);
  hostQueues.set(hostId, run.catch(() => {}));
  return run;
}

/** What is running (or queued) for a guest right now, if anything. */
export function activity(vmid) {
  try {
    const { uuid } = kvmContext(vmid);
    return busy.get(uuid) || null;
  } catch {
    return null;
  }
}

/** Mark a guest busy for another long job (a migration); refused while one runs. */
export function claimGuest(uuid, kind) {
  return claim(uuid, kind);
}

export function releaseGuest(uuid, entry) {
  if (busy.get(uuid) === entry) busy.delete(uuid);
}

function claim(uuid, kind) {
  const cur = busy.get(uuid);
  if (cur) throw badRequest(`${/^[aeiou]/i.test(cur.kind) ? "An" : "A"} ${cur.kind} of this guest is already ${cur.state || "running"}`, 409);
  const entry = { kind, state: "queued", startedAt: new Date().toISOString() };
  busy.set(uuid, entry);
  return entry;
}

// --- backup ----------------------------------------------------------------------------------

async function waitForBackupJob(host, uuid, timeoutMs) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const { stdout } = await virsh(host, ["domjobinfo", uuid]);
    const { type } = parseJobInfo(stdout);
    if (!type || /^none$/i.test(type)) break;
    if (Date.now() > until) {
      await virsh(host, ["domjobabort", uuid], { check: false });
      throw new Error("The backup did not finish in time and was aborted");
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  const { stdout } = await virsh(host, ["domjobinfo", uuid, "--completed"], { check: false });
  const job = parseJobInfo(stdout);
  if (!/^completed$/i.test(job.type)) {
    throw new Error(`Backup job ${job.type || "ended"}${job.error ? `: ${job.error}` : ""}`);
  }
}

async function copyDisks(host, disks, dir, { shared }) {
  for (const d of disks) {
    const args = ["qemu-img", "convert", "-O", "qcow2", "-o", "compat=1.1"];
    if (shared) args.push("-U");
    args.push(d.source, `${dir}/${d.target}.qcow2`);
    await exec(host, args, { timeoutMs: LONG });
  }
}

async function listSets(host, uuid) {
  const { stdout } = await exec(host, ["sh", "-c", LIST_SCRIPT, "sh", guestDir(host, uuid)], { timeoutMs: 60_000 });
  return parseBackupList(stdout);
}

async function listCheckpoints(host, uuid) {
  const { stdout, code } = await virsh(host, ["checkpoint-list", uuid, "--name", "--topological"], { check: false });
  return code === 0 ? parseNameList(stdout) : [];
}

/**
 * Live backup with backup-begin. With `checkpoint`, a checkpoint is created in
 * the same step; with `plan.kind === "incremental"`, only changes since the
 * parent's checkpoint are copied and each file is then pointed at the
 * parent's file.
 */
async function liveBackup(host, uuid, dir, disks, targets, { plan, checkpoint }) {
  const xml = buildBackupXml(dir, disks, targets, { incremental: plan.kind === "incremental" ? plan.checkpoint : null });
  if (checkpoint) {
    await writeFile(host, `${dir}/.checkpoint.xml`, buildCheckpointXml(checkpoint, disks, targets));
    await virsh(host, ["backup-begin", uuid, "/dev/stdin", `${dir}/.checkpoint.xml`], { input: xml });
  } else {
    await virsh(host, ["backup-begin", uuid, "/dev/stdin"], { input: xml });
  }
  await waitForBackupJob(host, uuid, LONG);
  await exec(host, ["rm", "-f", `${dir}/.checkpoint.xml`]);
  for (const d of disks) {
    // backup-begin records the live disk as the backing file: a full copy must
    // have none, an incremental one must point at the parent set's copy.
    const backing = plan.kind === "incremental" ? `../${plan.parent}/${d.target}.qcow2` : "";
    const args = ["qemu-img", "rebase", "-u", "-b", backing];
    if (backing) args.push("-F", "qcow2");
    await exec(host, [...args, `${dir}/${d.target}.qcow2`]);
  }
}

async function doBackup(host, uuid, mode, entry, { incremental = false, fullEvery = DEFAULT_FULL_EVERY } = {}) {
  entry.state = "running";
  const started = new Date();
  const id = backupStamp(started);
  const dir = setDir(host, uuid, id);
  const [{ stdout: blk }, meta, stats, state] = await Promise.all([
    virsh(host, ["domblklist", uuid, "--details"]),
    readMeta(host, uuid),
    domStats(host, uuid),
    domState(host, uuid),
  ]);
  const blocks = parseBlockList(blk);
  const disks = backupDisks(blocks);
  const targets = blocks.map((b) => b.target);
  if (!disks.some((d) => d.target === "vda")) throw new Error("The guest has no vda disk to back up");

  const live = state === "running" && mode === "snapshot";
  const useCheckpoints = incremental && live;
  // Without incremental backups, leftover checkpoints only cost write
  // overhead and block snapshot reverts.
  if (!incremental) await dropCheckpoints(host, uuid).catch((e) => console.warn(`[kvm-backup] dropping checkpoints: ${e.message}`));
  let plan = { kind: "full" };
  if (useCheckpoints) {
    plan = planBackup({
      sets: await listSets(host, uuid),
      checkpoints: await listCheckpoints(host, uuid),
      targets: disks.map((d) => d.target),
      fullEvery,
    });
  }
  const checkpoint = useCheckpoints ? checkpointName(id) : null;

  await exec(host, ["mkdir", "-p", dir]);
  let method = "qemu-img";
  let fellBack = null;
  try {
    if (live) {
      method = "backup-begin";
      try {
        await liveBackup(host, uuid, dir, disks, targets, { plan, checkpoint });
      } catch (err) {
        if (plan.kind !== "incremental") throw err;
        // A bitmap can be unusable (for example after QEMU crashed): start over with a full set.
        fellBack = err.message;
        console.warn(`[kvm-backup] incremental backup of ${uuid} failed (${err.message}); taking a full backup`);
        await exec(host, ["sh", "-c", 'rm -f -- "$1"/*.qcow2', "sh", dir]);
        await dropCheckpoints(host, uuid);
        plan = { kind: "full", reason: "incremental backup failed" };
        await liveBackup(host, uuid, dir, disks, targets, { plan, checkpoint });
      }
    } else if (state === "running" && mode === "suspend") {
      await virsh(host, ["suspend", uuid]);
      try {
        await copyDisks(host, disks, dir, { shared: true });
      } finally {
        await virsh(host, ["resume", uuid], { check: false });
      }
    } else if (state === "running" && mode === "stop") {
      await virsh(host, ["shutdown", uuid]).catch(ignoreError(/not running|not active/i));
      if (!(await waitForState(host, uuid, "stopped", 300_000))) {
        throw new Error("The guest did not shut down within 5 minutes, so the stop-mode backup was not taken");
      }
      try {
        await copyDisks(host, disks, dir, { shared: false });
      } finally {
        await virsh(host, ["start", uuid], { check: false });
      }
    } else {
      await copyDisks(host, disks, dir, { shared: state !== "stopped" });
    }

    // Only the newest checkpoint is needed for the next incremental backup.
    if (checkpoint) {
      for (const c of (await listCheckpoints(host, uuid)).reverse()) {
        if (c === checkpoint || !c.startsWith(CHECKPOINT_PREFIX)) continue;
        await deleteCheckpoint(host, uuid, c).catch((e) => console.warn(`[kvm-backup] could not delete checkpoint ${c}: ${e.message}`));
      }
    }

    const { stdout: xml } = await virsh(host, ["dumpxml", "--inactive", uuid]);
    await writeFile(host, `${dir}/domain.xml`, xml);
    await exec(host, ["chmod", "600", ...disks.map((d) => `${dir}/${d.target}.qcow2`)]);
    const { stdout: du } = await exec(host, ["du", "-sb", dir], { check: false });
    const finished = new Date();
    const s = stats.stats;
    const capOf = (target) => {
      for (let i = 0; i < Number(s["block.count"] || 0); i += 1) {
        if (s[`block.${i}.name`] === target) return Number(s[`block.${i}.capacity`] || 0) || null;
      }
      return null;
    };
    const manifest = {
      format: MANIFEST_FORMAT,
      id,
      uuid,
      name: stats.name,
      hostname: meta.hostname || stats.name,
      tags: meta.tags || "",
      ostype: meta.ostype || "l26",
      template_src: meta.template_src || "",
      createdAt: started.toISOString(),
      finishedAt: finished.toISOString(),
      durationSec: Math.round((finished - started) / 1000),
      mode,
      method,
      kind: plan.kind,
      parent: plan.kind === "incremental" ? plan.parent : null,
      depth: plan.kind === "incremental" ? plan.depth : 0,
      checkpoint,
      fullReason: plan.kind === "full" && useCheckpoints ? (fellBack ? `incremental failed: ${fellBack}` : plan.reason || null) : null,
      wasRunning: state === "running",
      vcpus: Number(s["vcpu.maximum"] || s["vcpu.current"] || 1),
      memoryMiB: Math.round(Number(s["balloon.maximum"] || 1048576) / 1024),
      disks: disks.map((d) => ({ target: d.target, file: `${d.target}.qcow2`, virtualSize: capOf(d.target), source: path.basename(d.source) })),
      sizeBytes: Number(String(du).split(/\s+/)[0]) || null,
    };
    await writeFile(host, `${dir}/backup.json`, `${JSON.stringify(manifest)}\n`);
    return manifest;
  } catch (err) {
    await exec(host, ["rm", "-rf", "--", dir], { check: false }).catch(() => {});
    // The checkpoint may exist without its backup: drop it so the next run is not built on it.
    if (checkpoint) await virsh(host, ["checkpoint-delete", uuid, checkpoint], { check: false }).catch(() => {});
    throw err;
  }
}

// --- off-site copies --------------------------------------------------------------------------

async function remoteSets(target, uuid, opts) {
  return parseBackupList(await remoteListing(target, uuid, opts));
}

/**
 * Copy every complete local set that the target lacks (parents first), then
 * apply the target's retention. Returns { target, uploaded, pruned }.
 */
async function syncOffsite(host, uuid, entry = null) {
  const target = offsiteTargetFor(host);
  if (!target) return null;
  const todo = planUploads(await listSets(host, uuid), await remoteSets(target, uuid, { fresh: true }));
  const uploaded = [];
  try {
    for (const s of todo) {
      if (entry) entry.state = `copying off-site (${uploaded.length + 1}/${todo.length})`;
      await uploadSet(target, host, uuid, setDir(host, uuid, s.id), s);
      uploaded.push(s.id);
    }
  } finally {
    forgetRemoteListing(target, uuid);
  }
  // Newest first, so a set is never deleted before the sets that build on it.
  const doomed = pickPrune(await remoteSets(target, uuid, { fresh: true }), target.keepLast)
    .sort((a, b) => (a.id < b.id ? 1 : -1));
  for (const s of doomed) await deleteRemoteSet(target, uuid, s.id);
  return { target: target.name, uploaded, pruned: doomed.map((s) => s.id) };
}

/**
 * Copy a guest's backups off-site now (for example after a target was set up).
 * Not async on purpose: a missing target or a busy guest throws right away, so
 * the caller can answer the request with the error instead of queueing it.
 */
export function syncBackupsOffsite({ vmid }) {
  const { host, uuid } = kvmContext(vmid);
  requireBackupDir(host);
  if (!offsiteTargetFor(host)) throw badRequest(`KVM host "${host.name}" has no off-site backup target`, 409);
  const entry = claim(uuid, "off-site copy");
  return enqueue(host.id, async () => {
    entry.state = "running";
    return syncOffsite(host, uuid, entry);
  }).finally(() => busy.delete(uuid));
}

/**
 * Make set `id` and every set it builds on complete on the host, downloading
 * from the off-site target what is missing. Returns the ids downloaded.
 */
async function ensureLocal(host, uuid, id, entry) {
  const local = await listSets(host, uuid);
  const here = new Set(local.filter((s) => s.complete).map((s) => s.id));
  const target = offsiteTargetFor(host);
  const remote = target ? await remoteSets(target, uuid) : [];
  const all = mergeSets(local, remote);
  const need = [id, ...ancestors(all, id)].filter((x) => !here.has(x));
  if (!need.length) return [];
  if (!target) throw badRequest("Backup not found on the host", 404);
  const byId = new Map(remote.filter((s) => s.complete).map((s) => [s.id, s]));
  const missing = need.filter((x) => !byId.has(x));
  if (missing.length) throw badRequest(`Backup ${missing[0]} is neither on the host nor off-site`, 404);
  for (const [i, x] of need.entries()) {
    if (entry) entry.state = `downloading from off-site (${i + 1}/${need.length})`;
    const dir = setDir(host, uuid, x);
    await exec(host, ["rm", "-rf", "--", dir]); // drop an incomplete local copy
    await downloadSet(target, host, uuid, dir, byId.get(x));
  }
  return need;
}

/**
 * Local and off-site sets as one list. Each set says where it is complete:
 * local, offsite. Chain fields come from whichever copy has a manifest.
 */
export function mergeSets(local, remote) {
  const out = new Map();
  for (const s of local) out.set(s.id, { ...s, local: s.complete, offsite: false });
  for (const r of remote) {
    const cur = out.get(r.id);
    if (cur) {
      cur.offsite = r.complete;
      if (!cur.complete && r.complete) Object.assign(cur, { ...r, local: false, offsite: true, complete: true });
    } else {
      out.set(r.id, { ...r, local: false, offsite: r.complete });
    }
  }
  return [...out.values()].sort((a, b) => (a.id < b.id ? 1 : -1));
}

/**
 * Back up a guest. Resolves when the backup is finished (or failed); the
 * work is queued behind other backups and restores on the same host.
 */
export async function runBackup({ vmid, mode = "snapshot", keepLast = null, incremental = false, fullEvery = DEFAULT_FULL_EVERY }) {
  if (!BACKUP_MODES.includes(mode)) throw badRequest("mode must be snapshot, suspend or stop");
  const { host, uuid } = kvmContext(vmid);
  requireBackupDir(host);
  const entry = claim(uuid, "backup");
  try {
    return await enqueue(host.id, async () => {
      const manifest = await doBackup(host, uuid, mode, entry, { incremental, fullEvery });
      if (keepLast) await pruneBackups({ vmid, keepLast }).catch((e) => console.warn(`[kvm-backup] prune failed: ${e.message}`));
      // A failed off-site copy does not fail the backup: it is reported next to it.
      let offsite = null;
      if (offsiteTargetFor(host)) {
        offsite = await syncOffsite(host, uuid, entry).catch((e) => ({ target: offsiteTargetFor(host)?.name, error: e.message }));
      }
      return { ...manifest, offsite };
    });
  } finally {
    busy.delete(uuid);
  }
}

// --- list / delete / prune ----------------------------------------------------------------

const LIST_SCRIPT = [
  'd="$1"',
  '[ -d "$d" ] || exit 0',
  'for s in "$d"/*/; do',
  '  [ -d "$s" ] || continue',
  '  echo "@@SET $(basename "$s")"',
  '  echo "@@SIZE $(du -sb "$s" 2>/dev/null | cut -f1)"',
  '  if [ -f "$s/backup.json" ]; then printf "@@MANIFEST "; tr -d "\\n" < "$s/backup.json"; echo; fi',
  "done",
].join("\n");

/**
 * A guest's backup sets on the host and, if the host has one, on its off-site
 * target: { backups, offsite: { target, error } | null }.
 */
export async function listBackups({ vmid }) {
  const { host, uuid } = kvmContext(vmid);
  if (!host.backupDir) return { backups: [], offsite: null };
  const target = offsiteTargetFor(host);
  const [local, remote] = await Promise.all([
    listSets(host, uuid),
    target ? remoteSets(target, uuid).then((r) => ({ r }), (e) => ({ r: [], error: e.message })) : { r: [] },
  ]);
  const sets = mergeSets(local, remote.r);
  const running = busy.get(uuid);
  return {
    backups: sets.map(({ manifest, ...s }) => ({
      ...s,
      dependents: s.complete ? dependents(sets, s.id).length : 0,
      state: s.complete ? "complete" : (running?.kind === "backup" ? "running" : "incomplete"),
    })),
    offsite: target ? { target: target.name, keepLast: target.keepLast, error: remote.error || null } : null,
  };
}

// Called before backup sets of a guest are deleted on the host (file browsing closes its mounts).
const removalHooks = [];
export function onSetsRemoved(fn) {
  removalHooks.push(fn);
}
async function beforeRemoval(host, uuid, ids) {
  for (const fn of removalHooks) {
    await Promise.resolve(fn(host, uuid, ids)).catch((e) => console.warn(`[kvm-backup] before-removal hook failed: ${e.message}`));
  }
}

export async function deleteBackup({ vmid, id }) {
  const { host, uuid } = kvmContext(vmid);
  const dir = setDir(host, uuid, id);
  if (busy.get(uuid)) throw badRequest("Wait for the running backup or restore of this guest to finish", 409);
  const target = offsiteTargetFor(host);
  const local = await listSets(host, uuid);
  const remote = target ? await remoteSets(target, uuid, { fresh: true }) : [];
  const deps = dependents(mergeSets(local, remote), id);
  if (deps.length) {
    throw badRequest(`${deps.length} newer incremental backup${deps.length > 1 ? "s build" : " builds"} on this one. Delete ${deps.length > 1 ? "them" : "it"} first.`, 409);
  }
  // Both copies go: a backup deleted here should not come back from off-site.
  if (local.some((s) => s.id === id)) {
    await beforeRemoval(host, uuid, [id]);
    await exec(host, ["rm", "-rf", "--", dir]);
  }
  if (remote.some((s) => s.id === id)) await deleteRemoteSet(target, uuid, id);
}

export async function pruneBackups({ vmid, keepLast }) {
  const { host, uuid } = kvmContext(vmid);
  // Newest first, so a set is never deleted before the sets that build on it.
  const doomed = pickPrune(await listSets(host, uuid), keepLast).sort((a, b) => (a.id < b.id ? 1 : -1));
  if (doomed.length) await beforeRemoval(host, uuid, doomed.map((s) => s.id));
  for (const s of doomed) await exec(host, ["rm", "-rf", "--", setDir(host, uuid, s.id)]);
  return doomed.map((s) => s.id);
}

async function readManifest(host, uuid, id) {
  const { stdout, code } = await exec(host, ["cat", `${setDir(host, uuid, id)}/backup.json`], { check: false });
  if (code !== 0) throw badRequest("Backup not found, or not complete", 404);
  const m = JSON.parse(stdout);
  if (m.format !== MANIFEST_FORMAT || !Array.isArray(m.disks) || !m.disks.length) throw new Error("Unsupported backup manifest");
  for (const d of m.disks) {
    if (!TARGET_RE.test(d.target) || d.file !== `${d.target}.qcow2`) throw new Error("Backup manifest lists an invalid disk");
  }
  if (m.kind === "incremental" && !isBackupId(m.parent)) throw new Error("Backup manifest has an invalid parent");
  return m;
}

/** Check that every set an incremental backup builds on is still there and complete. */
async function checkChain(host, uuid, m) {
  let cur = m;
  for (let i = 0; cur.kind === "incremental"; i += 1) {
    if (i > 365) throw new Error("Backup chain is too long");
    try {
      cur = await readManifest(host, uuid, cur.parent);
    } catch {
      throw badRequest(`Backup ${m.id} builds on ${cur.parent}, which is missing or incomplete`, 409);
    }
  }
}

/**
 * Make backup set `id` (and the sets it builds on) readable on the host for
 * file browsing, downloading from off-site what is missing. Returns its disk
 * files: { manifest, files }.
 */
export async function prepareBrowse(host, uuid, id) {
  if (!isBackupId(id)) throw badRequest("Invalid backup id");
  requireBackupDir(host);
  const readLocal = async () => {
    const m = await readManifest(host, uuid, id);
    await checkChain(host, uuid, m);
    return m;
  };
  let m;
  try {
    m = await readLocal();
  } catch (e) {
    if (!offsiteTargetFor(host) || ![404, 409].includes(e.status)) throw e;
    const entry = claim(uuid, "download");
    try {
      await enqueue(host.id, async () => {
        entry.state = "running";
        await ensureLocal(host, uuid, id, entry);
      });
    } finally {
      busy.delete(uuid);
    }
    m = await readLocal();
  }
  return { manifest: m, files: m.disks.map((d) => `${setDir(host, uuid, id)}/${d.file}`) };
}

// --- restore --------------------------------------------------------------------------------

async function createVolumeFrom(host, { name, capacityBytes, src }) {
  await virsh(host, ["vol-create", host.storagePool, "/dev/stdin"], {
    input: buildVolumeXml({ name, capacityBytes }),
  });
  const { stdout } = await virsh(host, ["vol-path", "--pool", host.storagePool, name]);
  const dst = stdout.trim();
  await exec(host, ["qemu-img", "convert", "-n", "-O", "qcow2", src, dst], { timeoutMs: LONG });
  return dst;
}

async function virtualSizeOf(host, file) {
  const { stdout } = await exec(host, ["qemu-img", "info", "-U", "--output=json", file]);
  return Number(JSON.parse(stdout)["virtual-size"]) || null;
}

async function restoreAsNew(host, uuid, id, { hostname, start }) {
  const m = await readManifest(host, uuid, id);
  await checkChain(host, uuid, m);
  const dir = setDir(host, uuid, id);
  const newUuid = crypto.randomUUID();
  const wanted = String(hostname || `${m.hostname}-restore`).trim();
  let name = sanitizeDomName(wanted);
  const taken = await virsh(host, ["dominfo", name], { check: false });
  if (taken.code === 0) name = `${name}-${newUuid.slice(0, 6)}`;

  const created = [];
  try {
    const paths = {};
    for (const d of m.disks) {
      const src = `${dir}/${d.file}`;
      const vol = d.target === "vda" ? `${name}-${newUuid.slice(0, 8)}.qcow2` : `${name}-${newUuid.slice(0, 8)}-${d.target}.qcow2`;
      const capacityBytes = d.virtualSize || (await virtualSizeOf(host, src));
      paths[d.target] = await createVolumeFrom(host, { name: vol, capacityBytes, src });
      created.push(paths[d.target]);
    }
    const { code: hasKvm } = await exec(host, ["test", "-e", "/dev/kvm"], { check: false });
    const xml = buildDomainXml({
      name,
      uuid: newUuid,
      title: wanted,
      cpu: m.vcpus,
      memoryMB: m.memoryMiB,
      diskPath: paths.vda,
      extraDisks: m.disks.filter((d) => d.target !== "vda").map((d) => ({ target: d.target, path: paths[d.target] })),
      network: host.network,
      accel: hasKvm === 0 ? "kvm" : "qemu",
      // template_src makes startVm attach a fresh seed: a new instance-id gives
      // the copy its own hostname and SSH host keys.
      meta: { hostname: wanted, ostype: m.ostype || "l26", template_src: m.template_src || "backup", tags: m.tags || "", restored_from: `${uuid}/${id}` },
    });
    await virsh(host, ["define", "/dev/stdin"], { input: xml });
  } catch (err) {
    for (const p of created) await virsh(host, ["vol-delete", p], { check: false }).catch(() => {});
    throw err;
  }
  const ref = kvmRef(host.id, newUuid);
  if (start) await startVm({ vmid: ref });
  return { vmid: ref, name, hostname: wanted, manifest: m };
}

async function restoreInPlace(host, uuid, id) {
  const m = await readManifest(host, uuid, id);
  await checkChain(host, uuid, m);
  if ((await domState(host, uuid)) !== "stopped") throw badRequest("Stop the guest before restoring a backup over it", 409);
  const dir = setDir(host, uuid, id);
  const { stdout: blk } = await virsh(host, ["domblklist", uuid, "--details", "--inactive"]);
  const current = Object.fromEntries(parseBlockList(blk).map((b) => [b.target, b]));
  for (const d of m.disks) {
    if (!current[d.target] || current[d.target].type !== "file") {
      throw badRequest(`Disk ${d.target} from the backup is no longer attached; restore as a new guest instead`, 409);
    }
  }
  // Named after the restore time, so restoring the same set twice cannot collide.
  const tag = backupStamp().toLowerCase();
  const created = [];
  const sources = {};
  try {
    for (const d of m.disks) {
      const base = path.basename(current[d.target].source).replace(/\.(qcow2|img|raw)$/i, "").replace(/-restored-\d{8}t\d{6}z$/, "");
      const vol = `${base}-restored-${tag}.qcow2`;
      const src = `${dir}/${d.file}`;
      const capacityBytes = d.virtualSize || (await virtualSizeOf(host, src));
      sources[d.target] = await createVolumeFrom(host, { name: vol, capacityBytes, src });
      created.push(sources[d.target]);
    }
  } catch (err) {
    for (const p of created) await virsh(host, ["vol-delete", p], { check: false }).catch(() => {});
    throw err;
  }
  // Checkpoint bitmaps and internal snapshots live inside the disks being
  // replaced: drop them. The next backup is a full one.
  await dropCheckpoints(host, uuid);
  const { stdout: snaps } = await virsh(host, ["snapshot-list", uuid, "--name"], { check: false });
  for (const s of snaps.split("\n").map((x) => x.trim()).filter(Boolean)) {
    await virsh(host, ["snapshot-delete", uuid, s, "--metadata"], { check: false });
  }
  const { stdout: xml } = await virsh(host, ["dumpxml", "--inactive", uuid]);
  await virsh(host, ["define", "/dev/stdin"], { input: replaceDiskSources(xml, sources) });
  for (const d of m.disks) {
    await virsh(host, ["vol-delete", current[d.target].source], { check: false }).catch(() => {});
  }
  return { vmid: kvmRef(host.id, uuid), manifest: m };
}

/**
 * Restore a backup set.
 *   target "new":     a new guest (new UUID, MAC, hostname and seed); the source is untouched.
 *   target "replace": the guest's disks are replaced; it must be stopped. Its snapshots go.
 */
export async function restoreBackup({ vmid, id, target = "new", hostname, start = true }) {
  const { host, uuid } = kvmContext(vmid);
  requireBackupDir(host);
  if (!isBackupId(id)) throw badRequest("Invalid backup id");
  if (!["new", "replace"].includes(target)) throw badRequest('target must be "new" or "replace"');
  // Before any download: an in-place restore needs the guest stopped.
  if (target === "replace" && (await domState(host, uuid)) !== "stopped") throw badRequest("Stop the guest before restoring a backup over it", 409);
  if (target === "new") assertPlaceable(host);
  const entry = claim(uuid, "restore");
  try {
    return await enqueue(host.id, async () => {
      entry.state = "running";
      const downloaded = await ensureLocal(host, uuid, id, entry);
      entry.state = "running";
      const result = target === "new" ? await restoreAsNew(host, uuid, id, { hostname, start }) : await restoreInPlace(host, uuid, id);
      return { ...result, downloaded };
    });
  } finally {
    busy.delete(uuid);
  }
}

// --- catalog: every backup on every host and off-site target ---------------------------------
//
// For the Backups page, including backups whose guest was deleted ("orphans").
// One SSH call per host lists its domains and its whole backup directory, so a
// host that does not answer is known as such and its guests are not mistaken
// for deleted ones.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const CATALOG_SCRIPT = [
  'bd="$1"; uri="$2"',
  'echo "@@DOMAINS"',
  'if ! virsh -q -c "$uri" list --all --uuid; then echo "@@DOMERR"; fi',
  'echo "@@ENDDOMAINS"',
  '[ -n "$bd" ] && [ -d "$bd" ] || exit 0',
  'for g in "$bd"/*/; do',
  '  [ -d "$g" ] || continue',
  '  u=$(basename "$g")',
  '  echo "@@GUEST $u"',
  '  for s in "$g"*/; do',
  '    [ -d "$s" ] || continue',
  '    echo "@@SET $(basename "$s")"',
  '    echo "@@SIZE $(du -sb "$s" 2>/dev/null | cut -f1)"',
  '    if [ -f "$s/backup.json" ]; then printf "@@MANIFEST "; tr -d "\\n" < "$s/backup.json"; echo; fi',
  '  done',
  'done',
].join("\n");

/** Parse the catalog script: { domains: Set<uuid> | null (listing failed), guests: Map<uuid, sets> }. */
export function parseHostCatalog(text) {
  const lines = String(text || "").split("\n");
  const end = lines.indexOf("@@ENDDOMAINS");
  const domLines = lines.slice(lines.indexOf("@@DOMAINS") + 1, end < 0 ? lines.length : end);
  const domains = domLines.includes("@@DOMERR") || end < 0
    ? null
    : new Set(domLines.map((l) => l.trim().toLowerCase()).filter((l) => UUID_RE.test(l)));
  const guests = new Map();
  let uuid = null;
  let chunk = [];
  const flush = () => { if (uuid) guests.set(uuid, parseBackupList(chunk.join("\n"))); };
  for (const line of lines.slice(end < 0 ? lines.length : end + 1)) {
    if (line.startsWith("@@GUEST ")) {
      flush();
      const u = line.slice(8).trim();
      uuid = UUID_RE.test(u) ? u : null;
      chunk = [];
    } else if (uuid) chunk.push(line);
  }
  flush();
  return { domains, guests };
}

export async function hostCatalog(host) {
  const { stdout } = await exec(host, ["sh", "-c", CATALOG_SCRIPT, "sh", host.backupDir || "", host.libvirtUri || "qemu:///system"], { timeoutMs: 120_000 });
  return parseHostCatalog(stdout);
}

/**
 * Where a set lives, for actions on backups without a guest:
 * { kind: "host", hostId } or { kind: "offsite", targetId }.
 */
function sourceOf(source) {
  if (source?.kind === "host") {
    const host = getKvmHost(String(source.hostId || ""));
    if (!host) throw badRequest("KVM host not found", 404);
    requireBackupDir(host);
    return { kind: "host", host, label: host.name };
  }
  if (source?.kind === "offsite") {
    const target = getBackupTarget(String(source.targetId || ""));
    if (!target) throw badRequest("Off-site target not found", 404);
    return { kind: "offsite", target, label: target.name };
  }
  throw badRequest('source must be { kind: "host", hostId } or { kind: "offsite", targetId }');
}

async function setsAt(src, uuid) {
  return src.kind === "host" ? listSets(src.host, uuid) : remoteSets(src.target, uuid, { fresh: true });
}

/** Copy one complete set from one KVM host to another (streamed through Nexus Forge). */
async function copySetBetweenHosts(srcHost, dstHost, uuid, set, entry) {
  const from = setDir(srcHost, uuid, set.id);
  const to = setDir(dstHost, uuid, set.id);
  await exec(dstHost, ["rm", "-rf", "--", to]);
  await exec(dstHost, ["mkdir", "-p", to]);
  const files = [...(set.disks || []).map((d) => d.file), "domain.xml", "backup.json"];
  try {
    for (const file of files) {
      if (!/^(?:[a-z]{2,4}\.qcow2|domain\.xml|backup\.json)$/.test(file)) throw new Error(`Unexpected file in backup: ${file}`);
      if (entry) entry.state = `copying ${set.id}/${file} from ${srcHost.name}`;
      const { stream, size } = await openReadStream(srcHost, `${from}/${file}`);
      watchIdle(stream, 120_000, `${from}/${file}`);
      const written = await writeStream(dstHost, `${to}/${file}`, stream);
      if (written !== size) throw new Error(`Copy of ${file} is incomplete: ${written} of ${size} bytes`);
    }
  } catch (err) {
    await exec(dstHost, ["rm", "-rf", "--", to], { check: false }).catch(() => {});
    throw err;
  }
}

/**
 * Restore backup `id` of guest `uuid` from any source (a host's backup
 * directory or an off-site target) as a new guest on KVM host `targetHostId`.
 * Works when the guest no longer exists. The chain is copied to the target
 * host's backup directory first; what is already there is reused.
 */
export async function restoreFromSource({ source, uuid, id, targetHostId, hostname, start = true }) {
  if (!UUID_RE.test(String(uuid))) throw badRequest("Invalid guest uuid");
  if (!isBackupId(id)) throw badRequest("Invalid backup id");
  const src = sourceOf(source);
  const dst = getKvmHost(String(targetHostId || ""));
  if (!dst) throw badRequest("Target KVM host not found", 404);
  assertPlaceable(dst);
  requireBackupDir(dst);
  const entry = claim(uuid, "restore");
  try {
    return await enqueue(dst.id, async () => {
      entry.state = "running";
      const available = await setsAt(src, uuid);
      const byId = new Map(available.filter((x) => x.complete).map((x) => [x.id, x]));
      if (!byId.has(id)) throw badRequest(`Backup ${id} is not complete at ${src.label}`, 404);
      const chain = [id, ...ancestors(available, id)];
      const missing = chain.filter((x) => !byId.has(x));
      if (missing.length) throw badRequest(`Backup ${id} builds on ${missing[0]}, which is not at ${src.label}`, 409);
      const here = new Set((await listSets(dst, uuid)).filter((x) => x.complete).map((x) => x.id));
      const need = [...chain].reverse().filter((x) => !here.has(x)); // parents first
      for (const [i, x] of need.entries()) {
        if (src.kind === "host" && src.host.id === dst.id) break; // already here
        entry.state = `fetching ${i + 1}/${need.length} from ${src.label}`;
        if (src.kind === "offsite") {
          const dir = setDir(dst, uuid, x);
          await exec(dst, ["rm", "-rf", "--", dir]);
          await downloadSet(src.target, dst, uuid, dir, byId.get(x));
        } else {
          await copySetBetweenHosts(src.host, dst, uuid, byId.get(x), entry);
        }
      }
      entry.state = "restoring";
      const result = await restoreAsNew(dst, uuid, id, { hostname, start });
      return { ...result, fetched: src.kind === "host" && src.host.id === dst.id ? [] : need, host: dst.name };
    });
  } finally {
    busy.delete(uuid);
  }
}

/**
 * After a guest moved from `srcHost` to `dstHost`: copy its complete backup
 * sets (parents first) into dstHost's backup directory, then remove them from
 * srcHost. Returns { moved, kept, note }; never throws for a failed copy, so a
 * finished migration is not reported as failed. The caller holds the guest.
 */
export async function moveBackupSets(srcHost, dstHost, uuid, entry = null) {
  if (!srcHost.backupDir) return { moved: 0, kept: 0, note: "" };
  let sets;
  try {
    sets = await listSets(srcHost, uuid);
  } catch (err) {
    return { moved: 0, kept: 0, note: `Could not list the backups on ${srcHost.name}: ${err.message}` };
  }
  const complete = sets.filter((s) => s.complete);
  if (!complete.length) return { moved: 0, kept: 0, note: "" };
  if (!dstHost.backupDir) {
    return { moved: 0, kept: complete.length, note: `${dstHost.name} has no backup directory, so ${complete.length} backup(s) stay on ${srcHost.name}. They are listed on the Backups page.` };
  }
  const order = [...complete].sort((a, b) => (a.depth || 0) - (b.depth || 0) || a.id.localeCompare(b.id));
  const here = new Set((await listSets(dstHost, uuid).catch(() => [])).filter((s) => s.complete).map((s) => s.id));
  try {
    for (const [i, set] of order.entries()) {
      if (entry) entry.state = `moving backups ${i + 1}/${order.length}`;
      if (!here.has(set.id)) await copySetBetweenHosts(srcHost, dstHost, uuid, set, entry);
    }
  } catch (err) {
    return { moved: 0, kept: complete.length, note: `Moving the backups failed (${err.message}); they stay on ${srcHost.name}.` };
  }
  await beforeRemoval(srcHost, uuid, sets.map((s) => s.id));
  await exec(srcHost, ["rm", "-rf", "--", guestDir(srcHost, uuid)], { check: false });
  return { moved: order.length, kept: 0, note: "" };
}

/** Delete one set at a source (refused while newer sets there build on it). */
export async function deleteFromSource({ source, uuid, id }) {
  if (!UUID_RE.test(String(uuid))) throw badRequest("Invalid guest uuid");
  if (!isBackupId(id)) throw badRequest("Invalid backup id");
  const src = sourceOf(source);
  if (busy.get(uuid)) throw badRequest("Wait for the running backup or restore of this guest to finish", 409);
  const sets = await setsAt(src, uuid);
  if (!sets.some((x) => x.id === id)) throw badRequest("Backup not found", 404);
  const deps = dependents(sets, id);
  if (deps.length) throw badRequest(`${deps.length} newer incremental backup(s) build on this one. Delete them first.`, 409);
  if (src.kind === "host") {
    await beforeRemoval(src.host, uuid, [id]);
    await exec(src.host, ["rm", "-rf", "--", setDir(src.host, uuid, id)]);
    await exec(src.host, ["rmdir", "--", guestDir(src.host, uuid)], { check: false });
  } else {
    await deleteRemoteSet(src.target, uuid, id);
  }
}

/** Delete every set of a guest at a source, newest first (for cleaning up after deleted guests). */
export async function deleteAllFromSource({ source, uuid }) {
  if (!UUID_RE.test(String(uuid))) throw badRequest("Invalid guest uuid");
  const src = sourceOf(source);
  if (busy.get(uuid)) throw badRequest("Wait for the running backup or restore of this guest to finish", 409);
  const ids = (await setsAt(src, uuid)).map((x) => x.id).sort().reverse();
  if (src.kind === "host") {
    await beforeRemoval(src.host, uuid, ids);
    await exec(src.host, ["rm", "-rf", "--", guestDir(src.host, uuid)]);
  } else {
    for (const x of ids) await deleteRemoteSet(src.target, uuid, x);
  }
  return ids;
}

export { targetCatalog, remoteManifest, enabledKvmHosts };
