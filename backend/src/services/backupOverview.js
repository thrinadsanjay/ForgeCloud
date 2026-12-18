import { pve, listAllGuests } from "../providers/index.js";
import { parseKvmRef } from "../providers/refs.js";
import { hostCatalog, targetCatalog, remoteManifest, enabledKvmHosts, dependents } from "../providers/kvm/kvmBackup.js";
import { offsiteTargetFor } from "../providers/kvm/kvmOffsite.js";
import { getKvmBackupJob, kvmBackupStatus } from "./kvmBackupScheduler.js";
import { backupComment, normalizeBackupJob } from "./pveBackupJobs.js";
import { canSeeTags } from "./visibility.js";

// One view of backups across providers, for the Backups page:
//   guests  - every guest the user can see, with its schedule, last run and backups
//   orphans - (admins) backups whose guest no longer exists: on a KVM host, in an
//             off-site bucket, or as Proxmox vzdump archives
//   sources - KVM hosts and off-site targets and whether they answered

const MAX_ORPHAN_MANIFESTS = 100;

const summary = (sets) => {
  const done = sets.filter((s) => s.complete);
  return {
    count: done.length,
    latest: done[0]?.id || null,
    sizeBytes: done.reduce((n, s) => n + (s.sizeBytes || 0), 0),
  };
};

const pveTime = (ctime) => (ctime ? new Date(ctime * 1000).toISOString() : null);

/** Sets of an orphaned guest, as shown in the list (no manifests). */
function orphanSets(sets) {
  return sets.map((s) => ({
    id: s.id,
    complete: !!s.complete,
    sizeBytes: s.sizeBytes ?? null,
    kind: s.kind || null,
    parent: s.parent || null,
    dependents: s.complete ? dependents(sets, s.id).length : 0,
  }));
}

/**
 * Split KVM backups into those of known guests and orphans. `domains` is the
 * union of guest UUIDs on every host that answered; if a host did not answer,
 * its guests could look orphaned, so `uncertain` is set on every orphan.
 */
export function classifyKvm({ hostCatalogs, targetCatalogs }) {
  const known = new Set();
  let allAnswered = true;
  for (const c of hostCatalogs) {
    if (c.domains) for (const u of c.domains) known.add(u);
    else allAnswered = false;
  }
  const orphans = [];
  for (const c of hostCatalogs) {
    if (!c.guests) continue;
    for (const [uuid, sets] of c.guests) {
      if (known.has(uuid) || !sets.length) continue;
      orphans.push({ uuid, source: { kind: "host", hostId: c.host.id, label: c.host.name }, sets, uncertain: !allAnswered });
    }
  }
  for (const c of targetCatalogs) {
    if (!c.guests) continue;
    for (const [uuid, sets] of c.guests) {
      if (known.has(uuid) || !sets.length) continue;
      orphans.push({ uuid, source: { kind: "offsite", targetId: c.target.id, label: c.target.name }, sets, uncertain: !allAnswered });
    }
  }
  return { known, orphans };
}

/** Group Proxmox archives by vmid; vmids without a guest are orphans. */
export function classifyPve(archives, guestVmids) {
  const byVmid = new Map();
  for (const a of archives) {
    if (a.vmid == null) continue;
    if (!byVmid.has(a.vmid)) byVmid.set(a.vmid, []);
    byVmid.get(a.vmid).push(a);
  }
  for (const list of byVmid.values()) list.sort((a, b) => (b.ctime || 0) - (a.ctime || 0));
  const orphans = [...byVmid.entries()].filter(([vmid]) => !guestVmids.has(vmid)).map(([vmid, list]) => ({ vmid, archives: list }));
  return { byVmid, orphans };
}

async function pveArchives() {
  const storages = await pve.listBackupStorages({});
  const lists = await Promise.all(storages.map((s) => pve.listBackupArchives({ storage: s.storage }).catch(() => [])));
  return lists.flat();
}

export async function backupOverview(user) {
  const isAdmin = user.role === "admin";
  const sources = [];
  const all = await listAllGuests();
  if (all.errors.proxmox) sources.push({ kind: "proxmox", label: "Proxmox", ok: false, error: all.errors.proxmox });
  const visible = [...all.vms.map((g) => ({ ...g, type: "vm" })), ...all.containers.map((g) => ({ ...g, type: "lxc" }))]
    .filter((g) => isAdmin || canSeeTags(g.tags, user));

  // KVM: one catalog per enabled host with a backup directory, one listing per off-site target in use.
  const hosts = enabledKvmHosts();
  const hostCatalogs = await Promise.all(hosts.map((host) => hostCatalog(host)
    .then((c) => ({ host, ...c }), (e) => ({ host, domains: null, guests: null, error: e.message }))));
  const targets = new Map();
  for (const h of hosts) {
    const t = offsiteTargetFor(h);
    if (t) targets.set(t.id, t);
  }
  const targetCatalogs = await Promise.all([...targets.values()].map((target) => targetCatalog(target)
    .then((guests) => ({ target, guests }), (e) => ({ target, guests: null, error: e.message }))));
  for (const c of hostCatalogs) sources.push({ kind: "kvm-host", id: c.host.id, label: c.host.name, ok: !c.error && !!c.domains, error: c.error || (c.domains ? null : "could not list guests") });
  for (const c of targetCatalogs) sources.push({ kind: "offsite", id: c.target.id, label: c.target.name, ok: !c.error, error: c.error || null });

  // Proxmox: archives on every backup storage of the node, and the jobs we manage.
  const pveOk = !all.errors.proxmox;
  const [archives, jobs] = pveOk
    ? await Promise.all([pveArchives().catch(() => []), pve.listBackupJobs().catch(() => [])])
    : [[], []];
  const pveGuestIds = new Set(all.vms.filter((g) => g.provider !== "kvm").concat(all.containers).map((g) => Number(g.vmid)));
  const pveClass = classifyPve(archives, pveGuestIds);

  const guests = visible.map((g) => {
    if (g.provider === "kvm") {
      const { hostId, uuid } = parseKvmRef(g.vmid);
      const hc = hostCatalogs.find((c) => c.host.id === hostId);
      const local = hc?.guests?.get(uuid) || [];
      const target = hc ? offsiteTargetFor(hc.host) : null;
      const remote = target ? targetCatalogs.find((c) => c.target.id === target.id)?.guests?.get(uuid) || [] : [];
      const job = getKvmBackupJob(g.vmid);
      const st = kvmBackupStatus(g.vmid);
      return {
        vmid: g.vmid,
        type: g.type,
        provider: "kvm",
        name: g.name,
        status: g.status,
        location: hc?.host.name || "",
        backupsEnabled: !!hc?.host.backupDir,
        schedule: job ? { enabled: job.enabled, schedule: job.schedule, mode: job.mode, keepLast: job.keepLast, incremental: job.incremental, nextRunAt: job.nextRunAt } : null,
        lastRun: st.lastRun || (job?.lastRunAt ? { at: job.lastRunAt, status: job.lastStatus, error: job.lastError } : null),
        running: st.running,
        backups: summary(local),
        offsite: target ? { target: target.name, ...summary(remote) } : null,
        listError: hc?.error || null,
      };
    }
    const vmid = Number(g.vmid);
    const job = normalizeBackupJob(jobs.find((j) => j.comment === backupComment(vmid)));
    const list = pveClass.byVmid.get(vmid) || [];
    return {
      vmid,
      type: g.type,
      provider: "proxmox",
      name: g.name,
      status: g.status,
      location: g.node || process.env.PROXMOX_NODE || "",
      backupsEnabled: true,
      schedule: job ? { enabled: job.enabled, schedule: job.schedule, mode: job.mode, keepLast: job.keepLast, storage: job.storage } : null,
      lastRun: null,
      running: null,
      backups: {
        count: list.length,
        latest: list[0] ? pveTime(list[0].ctime) : null,
        sizeBytes: list.reduce((n, a) => n + (a.size || 0), 0),
      },
      offsite: null,
      listError: null,
    };
  });

  let orphans = [];
  if (isAdmin) {
    const kvmClass = classifyKvm({ hostCatalogs, targetCatalogs });
    // Names: from a local manifest, or the newest off-site manifest (bounded).
    let fetched = 0;
    for (const o of kvmClass.orphans) {
      const withManifest = o.sets.find((s) => s.manifest);
      let m = withManifest?.manifest || null;
      if (!m && o.source.kind === "offsite" && fetched < MAX_ORPHAN_MANIFESTS) {
        const newest = o.sets.find((s) => s.complete);
        if (newest) {
          fetched += 1;
          m = await remoteManifest(targets.get(o.source.targetId), o.uuid, newest.id);
        }
      }
      orphans.push({
        provider: "kvm",
        uuid: o.uuid,
        name: m?.hostname || m?.name || null,
        source: o.source,
        uncertain: o.uncertain,
        sets: orphanSets(o.sets),
        ...summary(o.sets),
      });
    }
    orphans = orphans.concat(pveClass.orphans.map((o) => ({
      provider: "proxmox",
      vmid: o.vmid,
      name: o.archives.find((a) => a.notes)?.notes || null,
      source: { kind: "pve-storage", label: [...new Set(o.archives.map((a) => a.storage))].join(", ") },
      uncertain: false,
      archives: o.archives.map((a) => ({ ...a, createdAt: pveTime(a.ctime) })),
      count: o.archives.length,
      latest: o.archives[0] ? pveTime(o.archives[0].ctime) : null,
      sizeBytes: o.archives.reduce((n, a) => n + (a.size || 0), 0),
    })));
  }

  return {
    guests,
    orphans,
    sources,
    kvmHosts: isAdmin ? hosts.filter((h) => h.backupDir).map((h) => ({ id: h.id, name: h.name })) : [],
    generatedAt: new Date().toISOString(),
  };
}

