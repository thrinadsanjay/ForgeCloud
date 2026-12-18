import crypto from "crypto";
import path from "path";
import { exec, writeFile } from "./sshExec.js";
import { buildDomainXml, buildVolumeXml, xmlEscape } from "./domainXml.js";
import {
  virsh, kvmContext, readMeta, domState, domStats, sanitizeDomName, waitForState,
  ignoreError, startVm, SEED_TARGETS,
} from "./kvmDriver.js";
import { kvmRef } from "../refs.js";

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

export const BACKUP_MODES = ["snapshot", "suspend", "stop"];
export const MANIFEST_FORMAT = 1;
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

/** Rows of `virsh domblklist --details`: [{ type, device, target, source }]. */
export function parseBlockList(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4 || cols[0] === "Type" || /^-+$/.test(cols[0])) continue;
    const [type, device, target, ...rest] = cols;
    out.push({ type, device, target, source: rest.join(" ") });
  }
  return out;
}

/** The disks a backup copies: file-backed disks, not the cloud-init seed or CD-ROMs. */
export function backupDisks(blocks) {
  return blocks.filter((b) => b.type === "file" && b.device === "disk" && b.source && b.source !== "-"
    && !SEED_TARGETS.has(b.target) && TARGET_RE.test(b.target));
}

/** <domainbackup> for `virsh backup-begin`: listed disks go to dir, all others are skipped. */
export function buildBackupXml(dir, disks, allTargets = []) {
  const wanted = new Set(disks.map((d) => d.target));
  return [
    "<domainbackup mode='push'>",
    "  <disks>",
    ...disks.map((d) => `    <disk name='${xmlEscape(d.target)}' backup='yes' type='file'><target file='${xmlEscape(`${dir}/${d.target}.qcow2`)}'/><driver type='qcow2'/></disk>`),
    ...allTargets.filter((t) => !wanted.has(t)).map((t) => `    <disk name='${xmlEscape(t)}' backup='no'/>`),
    "  </disks>",
    "</domainbackup>",
    "",
  ].join("\n");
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
          manifest: m,
        });
      } catch {
        cur.complete = false;
      }
    }
  }
  return sets.sort((a, b) => (a.id < b.id ? 1 : -1));
}

/** Sets to delete for keep-last retention; incomplete sets older than `staleMs` go too. */
export function pickPrune(sets, keepLast, { now = Date.now(), staleMs = 6 * 3600 * 1000 } = {}) {
  const complete = sets.filter((s) => s.complete).sort((a, b) => (a.id < b.id ? 1 : -1));
  const doomed = complete.slice(Math.max(1, Number(keepLast) || 1));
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

function claim(uuid, kind) {
  const cur = busy.get(uuid);
  if (cur) throw badRequest(`A ${cur.kind} of this guest is already ${cur.state || "running"}`, 409);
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

async function doBackup(host, uuid, mode, entry) {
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
  if (!disks.some((d) => d.target === "vda")) throw new Error("The guest has no vda disk to back up");

  await exec(host, ["mkdir", "-p", dir]);
  let method = "qemu-img";
  try {
    if (state === "running" && mode === "snapshot") {
      method = "backup-begin";
      await virsh(host, ["backup-begin", uuid, "/dev/stdin"], { input: buildBackupXml(dir, disks, blocks.map((b) => b.target)) });
      await waitForBackupJob(host, uuid, LONG);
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
    throw err;
  }
}

/**
 * Back up a guest. Resolves when the backup is finished (or failed); the
 * work is queued behind other backups and restores on the same host.
 */
export async function runBackup({ vmid, mode = "snapshot", keepLast = null }) {
  if (!BACKUP_MODES.includes(mode)) throw badRequest("mode must be snapshot, suspend or stop");
  const { host, uuid } = kvmContext(vmid);
  requireBackupDir(host);
  const entry = claim(uuid, "backup");
  try {
    return await enqueue(host.id, async () => {
      const manifest = await doBackup(host, uuid, mode, entry);
      if (keepLast) await pruneBackups({ vmid, keepLast }).catch((e) => console.warn(`[kvm-backup] prune failed: ${e.message}`));
      return manifest;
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

export async function listBackups({ vmid }) {
  const { host, uuid } = kvmContext(vmid);
  if (!host.backupDir) return [];
  const { stdout } = await exec(host, ["sh", "-c", LIST_SCRIPT, "sh", guestDir(host, uuid)], { timeoutMs: 60_000 });
  const running = busy.get(uuid);
  return parseBackupList(stdout).map(({ manifest, ...s }) => ({
    ...s,
    state: s.complete ? "complete" : (running?.kind === "backup" ? "running" : "incomplete"),
  }));
}

export async function deleteBackup({ vmid, id }) {
  const { host, uuid } = kvmContext(vmid);
  const dir = setDir(host, uuid, id);
  if (busy.get(uuid)) throw badRequest("Wait for the running backup or restore of this guest to finish", 409);
  await exec(host, ["rm", "-rf", "--", dir]);
}

export async function pruneBackups({ vmid, keepLast }) {
  const { host, uuid } = kvmContext(vmid);
  const { stdout } = await exec(host, ["sh", "-c", LIST_SCRIPT, "sh", guestDir(host, uuid)], { timeoutMs: 60_000 });
  const doomed = pickPrune(parseBackupList(stdout), keepLast);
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
  return m;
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
  // Internal snapshots live inside the disks being replaced: drop their metadata.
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
  const entry = claim(uuid, "restore");
  try {
    return await enqueue(host.id, async () => {
      entry.state = "running";
      return target === "new" ? restoreAsNew(host, uuid, id, { hostname, start }) : restoreInPlace(host, uuid, id);
    });
  } finally {
    busy.delete(uuid);
  }
}
