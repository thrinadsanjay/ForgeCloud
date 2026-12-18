import { Router } from "express";
import { pve, hypervisorFor, listAllGuests, toResourceId, resourceLabel, capabilitiesFor, providerName } from "../providers/index.js";
import { enabledKvmHosts } from "../providers/kvm/kvmHostStore.js";
import { logAudit } from "../services/auditService.js";
import { requireAuth } from "../middleware/auth.js";
import { getOwner, removeOwner, allOwners, setOwnerIp, setOwner } from "../services/ownershipStore.js";
import { getExpiry, extendExpiry, removeExpiry, allExpiries, isExpired, setDefaultExpiry } from "../services/expiryStore.js";
import { listBackups as kvmListBackups, deleteBackup as kvmDeleteBackup, restoreBackup as kvmRestoreBackup, activity as kvmActivity, isBackupId } from "../providers/kvm/kvmBackup.js";
import { openBrowse, listBrowse, closeBrowse, browseSessions, createDownloadTicket } from "../providers/kvm/kvmFileRestore.js";
import { getKvmBackupJob, saveKvmBackupJob, deleteKvmBackupJob, startKvmBackup, startOffsiteSync, kvmBackupStatus, checkFullEvery } from "../services/kvmBackupScheduler.js";
import { serverTimeZone } from "../services/backupSchedule.js";
import { getKvmHost } from "../providers/kvm/kvmHostStore.js";
import { parseKvmRef } from "../providers/refs.js";
import { canSeeTags } from "../services/visibility.js";
import { parseTags, sanitizeTag, envTag } from "../services/tags.js";
import { listJobs } from "../services/jobStore.js";
import { submitProvisionRequest, resizeNeedsApproval, listProvisionRequests } from "../services/requestStore.js";
import { canReviewDeployments } from "../constants/roles.js";
import { issueConsoleTicket } from "../providers/consoleTickets.js";

const router = Router();
router.use(requireAuth);

// Visibility is tag-driven: admins see everything; everyone else sees a
// resource only if its Proxmox tags include their user tag or a group tag.
// Works on raw Proxmox items (tags = string) or normalized items (tags = array).
function filterByVisibility(items, user) {
  if (user.role === "admin") return items;
  return items.filter((i) => canSeeTags(i.tags, user));
}

// OS lookups hit the Proxmox config API (one request per resource), so we
// cache the resolved, human-friendly label by VMID. A VM's OS effectively
// never changes, so the cache lives for the process lifetime and is only
// cleared when a resource is deleted.
const osCache = new Map();

// Turn a raw Proxmox ostype into something readable. Containers report the
// template family already (ubuntu/debian/...); VMs report short codes.
function prettyOs(ostype, type) {
  if (!ostype) return null;
  if (type === "container") {
    return ostype.charAt(0).toUpperCase() + ostype.slice(1);
  }
  const vmMap = {
    l24: "Linux 2.4",
    l26: "Linux",
    other: "Other",
    solaris: "Solaris",
    wxp: "Windows XP",
    w2k: "Windows 2000",
    w2k3: "Windows 2003",
    w2k8: "Windows 2008",
    wvista: "Windows Vista",
    win7: "Windows 7",
    win8: "Windows 8",
    win10: "Windows 10",
    win11: "Windows 11",
  };
  return vmMap[ostype] || ostype;
}

// Attach an `os` label to each resource, fetching (and caching) the config
// ostype only for resources we haven't seen before.
async function enrichOs(items) {
  await Promise.all(
    items.map(async (r) => {
      if (osCache.has(r.vmid)) {
        r.os = osCache.get(r.vmid);
        return;
      }
      const ostype = await hypervisorFor(r.vmid)
        .getResourceOsType({ vmid: r.vmid, type: r.type })
        .catch(() => null);
      const os = prettyOs(ostype, r.type);
      osCache.set(r.vmid, os);
      r.os = os;
    })
  );
}

// The Connect button and terminal need a VM's IP. It's recorded at provision
// time, but VMs created outside the provisioner (or ones whose guest agent
// hadn't reported an address yet) have no stored IP. For running VMs missing an
// IP, do a live guest-agent lookup and persist it so the Resources list shows
// the Connect action and the terminal route resolves the host without a second
// lookup. Only VMs are probed — the guest-agent endpoint is qemu-specific.
async function enrichIps(items) {
  await Promise.all(
    items.map(async (r) => {
      if (r.ip || r.type !== "vm" || r.status !== "running") return;
      const ip = await hypervisorFor(r.vmid).getGuestAgentIp({ vmid: r.vmid }).catch(() => null);
      if (ip) {
        r.ip = ip;
        setOwnerIp(r.vmid, ip);
      }
    })
  );
}

// Expiry metadata surfaced to the UI: when it expires, whether it's already
// expired, and how many whole days remain (negative once past due).
function expiryFields(vmid) {
  const rec = getExpiry(vmid);
  if (!rec) return { expiresAt: null, expired: false, daysLeft: null };
  const ms = new Date(rec.expiresAt).getTime() - Date.now();
  return {
    expiresAt: rec.expiresAt,
    expired: ms <= 0,
    daysLeft: Math.ceil(ms / 86400_000),
  };
}

// --- Dashboard metrics ---
router.get("/dashboard", async (req, res) => {
  try {
    // Soft-fail when Proxmox is down — empty inventory after the HTTP timeout,
    // never leave the portal waiting on a TCP hang.
    const guests = await listAllGuests();
    const vmResult = { ok: !guests.errors.proxmox, error: guests.errors.proxmox };
    const ctResult = vmResult;

    const vms = filterByVisibility(guests.vms, req.user);
    const lxc = filterByVisibility(guests.containers, req.user);
    const kvmVms = vms.filter((v) => v.provider === "kvm");

    const runningVms = vms.filter((v) => v.status === "running").length;
    const runningLxc = lxc.filter((c) => c.status === "running").length;
    const stoppedVms = vms.length - runningVms;
    const stoppedLxc = lxc.length - runningLxc;

    let node = null;
    if (req.user.role === "admin" && (vmResult.ok || ctResult.ok)) {
      const nodeStatus = await pve.getNodeStatus({}).catch(() => null);
      if (nodeStatus) {
        node = {
          name: nodeStatus.node || process.env.PROXMOX_NODE || null,
          cpu: nodeStatus.cpu,
          memoryUsed: nodeStatus.memory?.used,
          memoryTotal: nodeStatus.memory?.total,
          uptime: nodeStatus.uptime,
          loadavg: nodeStatus.loadavg,
        };
      }
    }

    res.json({
      scope: req.user.role === "admin" ? "all" : "owned",
      counts: {
        // Legacy flat fields (kept for older clients)
        vms: vms.length,
        containers: lxc.length,
        running: runningVms + runningLxc,
        stopped: stoppedVms + stoppedLxc,
        // Breakdown (vm counts include KVM guests; kvm is the KVM share)
        vm: { total: vms.length, running: runningVms, stopped: stoppedVms },
        kvm: { total: kvmVms.length, running: kvmVms.filter((v) => v.status === "running").length, hosts: enabledKvmHosts().length },
        lxc: { total: lxc.length, running: runningLxc, stopped: stoppedLxc },
      },
      node,
      proxmoxOk: vmResult.ok || ctResult.ok,
      proxmoxError: vmResult.ok || ctResult.ok ? null : (vmResult.error || ctResult.error || null),
      kvmError: guests.errors.kvm || null,
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// --- Inventory ---
router.get("/resources", async (req, res) => {
  try {
    const guests = await listAllGuests();
    const allVms = guests.vms;
    const allContainers = guests.containers;
    const norm = (item, type) => ({
      vmid: item.vmid,
      provider: item.provider || "proxmox",
      hostId: item.hostId || null,
      capabilities: capabilitiesFor(item.vmid),
      name: item.name,
      type,
      status: item.status,
      cpu: item.cpus || item.maxcpu,
      maxmem: item.maxmem,
      maxdisk: item.maxdisk,
      uptime: item.uptime,
      owner: getOwner(item.vmid)?.username || null,
      ip: getOwner(item.vmid)?.ip || null,
      tags: parseTags(item.tags),
      maxdiskGB: item.maxdisk ? Math.round(item.maxdisk / 1024 ** 3) : null,
      memGB: item.maxmem ? Math.round(item.maxmem / 1024 ** 3) : null,
      os: null,
      ...expiryFields(item.vmid),
    });
    const combined = [
      ...allVms.map((v) => norm(v, "vm")),
      ...allContainers.map((c) => norm(c, "container")),
    ].filter((r) => toResourceId(r.vmid) != null);
    // Only resolve OS for resources the caller can actually see, so non-admins
    // don't trigger config reads across the whole node.
    const visible = filterByVisibility(combined, req.user);
    await Promise.all([enrichOs(visible), enrichIps(visible)]);
    res.json(visible);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// --- Lifecycle actions ---
// type = 'vm' | 'container', action = start|stop|shutdown|reboot|reset|delete
// (reset = hard reset, VM-only — LXC has no equivalent Proxmox endpoint).
// VM actions go to the guest's provider (Proxmox or KVM); containers are Proxmox-only.
const ACTIONS = {
  vm: {
    start: (a) => hypervisorFor(a.vmid).startVm(a),
    stop: (a) => hypervisorFor(a.vmid).stopVm(a),
    shutdown: (a) => hypervisorFor(a.vmid).shutdownVm(a),
    reboot: (a) => hypervisorFor(a.vmid).rebootVm(a),
    reset: (a) => hypervisorFor(a.vmid).resetVm(a),
    delete: (a) => hypervisorFor(a.vmid).deleteVm(a),
  },
  container: {
    start: pve.startContainer,
    stop: pve.stopContainer,
    shutdown: pve.shutdownContainer,
    reboot: pve.rebootContainer,
    delete: pve.deleteContainer,
  },
};

router.post("/resources/:type/:vmid/:action(start|stop|shutdown|reboot|delete|reset)", async (req, res) => {
  const { type, vmid, action } = req.params;
  const fn = ACTIONS[type]?.[action];
  if (!fn) {
    return res.status(400).json({ error: `Invalid type/action: ${type}/${action}` });
  }

  const numericVmid = toResourceId(vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${vmid}` });
  const isAdmin = req.user.role === "admin";

  // Non-admins may only act on resources visible to them by tag (their own
  // user tag or a group tag). Consistent with what they see in the list.
  if (!isAdmin) {
    const tags = await hypervisorFor(numericVmid).getResourceTags({ vmid: numericVmid, type }).catch(() => "");
    if (!canSeeTags(tags, req.user)) {
      return res.status(403).json({ error: "You can only manage resources assigned to you or your group" });
    }
  }

  // Starting a resource is blocked while expired for everyone (including admins).
  // Owners request a renew; admins/approvers approve it before power-on works again.
  if (action === "start" && isExpired(numericVmid)) {
    return res.status(403).json({
      error: "Resource is expired — request a renewal and wait for approval before powering on",
    });
  }

  // Starting a non-expired resource is admin-only (owners use Renew when expired).
  if (action === "start" && !isAdmin) {
    return res.status(403).json({ error: "Only admins can start a stopped resource" });
  }

  // Deleting is admin-only.
  if (action === "delete" && !isAdmin) {
    return res.status(403).json({ error: "Only admins can delete resources" });
  }

  // A KVM backup or restore holds the guest's disks: no power changes meanwhile.
  const busyWith = providerName(numericVmid) === "kvm" ? kvmActivity(numericVmid) : null;
  if (busyWith) {
    return res.status(409).json({ error: `A ${busyWith.kind} of this guest is ${busyWith.state || "running"}; try again when it has finished` });
  }

  try {
    await fn({ vmid: numericVmid });
    if (action === "delete") {
      removeOwner(numericVmid);
      removeExpiry(numericVmid);
      osCache.delete(numericVmid);
      // Backup sets stay on the host (as Proxmox keeps vzdump files); the schedule goes.
      if (providerName(numericVmid) === "kvm") deleteKvmBackupJob(numericVmid);
    }
    logAudit({
      actor: req.user,
      action: `${type}.${action}`,
      target: resourceLabel(numericVmid),
      status: "success",
    });
    res.json({ ok: true });
  } catch (err) {
    logAudit({
      actor: req.user,
      action: `${type}.${action}`,
      target: resourceLabel(numericVmid),
      status: "failure",
      detail: { error: err.message },
    });
    res.status(502).json({ error: err.message });
  }
});

// --- Edit resource specs ---
// Owners and admins may resize CPU/RAM (and grow disk) on their resources.
// cores/memory hot-apply where the guest supports it; disk can only grow.
router.put("/resources/:type/:vmid/config", async (req, res) => {
  const { type, vmid } = req.params;
  if (type !== "vm" && type !== "container") {
    return res.status(400).json({ error: `Invalid type: ${type}` });
  }

  const numericVmid = toResourceId(vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${vmid}` });
  const isAdmin = req.user.role === "admin";
  if (!isAdmin) {
    const tags = await hypervisorFor(numericVmid).getResourceTags({ vmid: numericVmid, type }).catch(() => "");
    if (!canSeeTags(tags, req.user)) {
      return res.status(403).json({ error: "You can only edit resources assigned to you or your group" });
    }
  }

  const cores = req.body?.cpu != null ? Number(req.body.cpu) : undefined;
  const memoryGB = req.body?.memoryGB != null ? Number(req.body.memoryGB) : undefined;
  const diskGB = req.body?.diskGB != null ? Number(req.body.diskGB) : undefined;

  if (cores === undefined && memoryGB === undefined && diskGB === undefined) {
    return res.status(400).json({ error: "Provide at least one of cpu, memoryGB, diskGB" });
  }
  if ([cores, memoryGB, diskGB].some((v) => v !== undefined && (!Number.isFinite(v) || v <= 0))) {
    return res.status(400).json({ error: "cpu, memoryGB and diskGB must be positive numbers" });
  }

  const hv = hypervisorFor(numericVmid);
  const edit = type === "vm" ? hv.editVm : hv.editContainer;
  try {
    await edit({
      vmid: numericVmid,
      cores,
      memory: memoryGB !== undefined ? memoryGB * 1024 : undefined,
      diskGB,
    });
    logAudit({
      actor: req.user,
      action: `${type}.edit`,
      target: resourceLabel(numericVmid),
      status: "success",
      detail: { cpu: cores, memoryGB, diskGB },
    });
    res.json({ ok: true });
  } catch (err) {
    logAudit({
      actor: req.user,
      action: `${type}.edit`,
      target: resourceLabel(numericVmid),
      status: "failure",
      detail: { error: err.message },
    });
    res.status(502).json({ error: err.message });
  }
});

// --- Resize (with approval routing) ---
// Decides whether a requested resize is within the size policy or needs admin
// approval. It does NOT apply anything: for a small change the client confirms
// the reboot and then applies via the config route; for a large change we open
// an approval request (applied on approval, rebooted on the owner's consent).
router.post("/resources/:type/:vmid/resize", async (req, res) => {
  const { type, vmid } = req.params;
  if (type !== "vm" && type !== "container") {
    return res.status(400).json({ error: `Invalid type: ${type}` });
  }

  const numericVmid = toResourceId(vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${vmid}` });
  const isAdmin = req.user.role === "admin";
  if (!isAdmin) {
    const tags = await hypervisorFor(numericVmid).getResourceTags({ vmid: numericVmid, type }).catch(() => "");
    if (!canSeeTags(tags, req.user)) {
      return res.status(403).json({ error: "You can only resize resources assigned to you or your group" });
    }
  }

  const cpu = req.body?.cpu != null ? Number(req.body.cpu) : undefined;
  const memoryGB = req.body?.memoryGB != null ? Number(req.body.memoryGB) : undefined;
  const diskGB = req.body?.diskGB != null ? Number(req.body.diskGB) : undefined;
  const current = req.body?.current && typeof req.body.current === "object" ? req.body.current : {};
  const hostname = typeof req.body?.hostname === "string" ? req.body.hostname : null;

  if (cpu === undefined && memoryGB === undefined && diskGB === undefined) {
    return res.status(400).json({ error: "Provide at least one of cpu, memoryGB, diskGB" });
  }
  if ([cpu, memoryGB, diskGB].some((v) => v !== undefined && (!Number.isFinite(v) || v <= 0))) {
    return res.status(400).json({ error: "cpu, memoryGB and diskGB must be positive numbers" });
  }

  // Evaluate against the size policy on the target totals.
  const needsApproval = resizeNeedsApproval({ cpu, memoryGB, diskGB });

  if (!needsApproval) {
    // Within policy — the client will confirm the reboot, apply via /config,
    // then reboot. Nothing to persist here.
    return res.json({ status: "reboot_required", approvalRequired: false });
  }

  const payload = { type, vmid: numericVmid, hostname, cpu, memoryGB, diskGB, current };
  const result = await submitProvisionRequest({ kind: "resize", payload, requestedBy: req.user.username, source: "portal" });
  logAudit({
    actor: req.user,
    action: "resize.request",
    target: resourceLabel(numericVmid),
    detail: { requestId: result.request.id, cpu, memoryGB, diskGB, status: result.request.status },
  });
  res.json({ status: "pending_approval", approvalRequired: true, requestId: result.request.id });
});

// --- Snapshots & backups ---
// Both are management actions on a specific guest, so they share the same
// tag-based visibility gate: admins always, otherwise the caller must be able
// to see the resource (own user tag or a group tag).
async function assertCanManage(req, res, type, numericVmid) {
  if (req.user.role === "admin") return true;
  const tags = await hypervisorFor(numericVmid).getResourceTags({ vmid: numericVmid, type }).catch(() => "");
  if (!canSeeTags(tags, req.user)) {
    res.status(403).json({ error: "You can only manage resources assigned to you or your group" });
    return false;
  }
  return true;
}

// Proxmox snapshot names: start with a letter, then letters/digits/_/-.
const SNAP_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
// Our marker so we can find (and only touch) the backup job we manage per guest.
const backupComment = (vmid) => `nexus-forge-backup-vmid-${vmid}`;

function parseKeepLast(job) {
  const prune = job?.["prune-backups"];
  if (prune) {
    const m = /keep-last=(\d+)/.exec(prune);
    if (m) return Number(m[1]);
  }
  if (job?.maxfiles != null) return Number(job.maxfiles);
  return null;
}

// KVM guests: Nexus Forge keeps the schedule and runs the backups itself
// (services/kvmBackupScheduler.js); the backup "storage" is the host's backup directory.
function kvmBackupTarget(id) {
  const host = getKvmHost(parseKvmRef(id).hostId);
  return host?.backupDir ? [{ storage: "backup-dir", path: host.backupDir, type: "dir" }] : [];
}

function kvmBackupConfig(id) {
  const job = getKvmBackupJob(id);
  return job
    ? {
      enabled: job.enabled,
      storage: "backup-dir",
      schedule: job.schedule,
      mode: job.mode,
      keepLast: job.keepLast,
      incremental: job.incremental,
      fullEvery: job.fullEvery,
      nextRunAt: job.nextRunAt,
      lastRunAt: job.lastRunAt,
      lastStatus: job.lastStatus,
      lastError: job.lastError,
    }
    : null;
}

function normalizeBackupJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    enabled: job.enabled === 1 || job.enabled === "1" || job.enabled === true,
    storage: job.storage || "",
    schedule: job.schedule || "",
    mode: job.mode || "snapshot",
    keepLast: parseKeepLast(job),
  };
}

// GET snapshots for a guest.
router.get("/resources/:type/:vmid/snapshots", async (req, res) => {
  const { type } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;
  try {
    const snapshots = await hypervisorFor(numericVmid).listSnapshots({ vmid: numericVmid, type });
    res.json(snapshots.map((s) => ({
      name: s.name,
      description: s.description || "",
      snaptime: s.snaptime ? s.snaptime * 1000 : null,
      vmstate: !!s.vmstate,
      parent: s.parent || null,
    })));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST create a snapshot.
router.post("/resources/:type/:vmid/snapshots", async (req, res) => {
  const { type } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;

  const name = String(req.body?.name || "").trim();
  if (!SNAP_NAME_RE.test(name)) {
    return res.status(400).json({ error: "Snapshot name must start with a letter and contain only letters, digits, '-' or '_' (max 40)." });
  }
  try {
    await hypervisorFor(numericVmid).createSnapshot({
      vmid: numericVmid, type, snapname: name,
      description: req.body?.description ? String(req.body.description) : undefined,
      vmstate: !!req.body?.includeRam,
    });
    logAudit({ actor: req.user, action: `${type}.snapshot.create`, target: resourceLabel(numericVmid), status: "success", detail: { snapshot: name } });
    res.json({ ok: true });
  } catch (err) {
    logAudit({ actor: req.user, action: `${type}.snapshot.create`, target: resourceLabel(numericVmid), status: "failure", detail: { error: err.message } });
    res.status(502).json({ error: err.message });
  }
});

// POST rollback (restore) to a snapshot.
router.post("/resources/:type/:vmid/snapshots/:snap/rollback", async (req, res) => {
  const { type, snap } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;
  try {
    await hypervisorFor(numericVmid).rollbackSnapshot({ vmid: numericVmid, type, snapname: snap });
    logAudit({ actor: req.user, action: `${type}.snapshot.rollback`, target: resourceLabel(numericVmid), status: "success", detail: { snapshot: snap } });
    res.json({ ok: true });
  } catch (err) {
    logAudit({ actor: req.user, action: `${type}.snapshot.rollback`, target: resourceLabel(numericVmid), status: "failure", detail: { error: err.message, snapshot: snap } });
    res.status(502).json({ error: err.message });
  }
});

// DELETE a snapshot.
router.delete("/resources/:type/:vmid/snapshots/:snap", async (req, res) => {
  const { type, snap } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;
  try {
    await hypervisorFor(numericVmid).deleteSnapshot({ vmid: numericVmid, type, snapname: snap });
    logAudit({ actor: req.user, action: `${type}.snapshot.delete`, target: resourceLabel(numericVmid), status: "success", detail: { snapshot: snap } });
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET the backup schedule for a guest + the backup-capable storages.
router.get("/resources/:type/:vmid/backup", async (req, res) => {
  const { type } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;
  if (providerName(numericVmid) === "kvm") {
    return res.json({
      provider: "kvm",
      config: kvmBackupConfig(numericVmid),
      storages: kvmBackupTarget(numericVmid),
      timeZone: serverTimeZone(),
      ...kvmBackupStatus(numericVmid),
    });
  }
  try {
    const [jobs, storages] = await Promise.all([
      pve.listBackupJobs().catch(() => []),
      pve.listBackupStorages({}).catch(() => []),
    ]);
    const job = jobs.find((j) => j.comment === backupComment(numericVmid));
    res.json({ config: normalizeBackupJob(job), storages });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST create/update the backup schedule for a guest.
router.post("/resources/:type/:vmid/backup", async (req, res) => {
  const { type } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;

  const { enabled, storage, schedule, mode = "snapshot", keepLast = 3 } = req.body || {};
  if (providerName(numericVmid) === "kvm") {
    if (!kvmBackupTarget(numericVmid).length) return res.status(409).json({ error: "This KVM host has no backup directory. Set one under Admin → KVM hosts." });
    try {
      const job = saveKvmBackupJob(numericVmid, {
        enabled, schedule, mode, keepLast, incremental: !!req.body?.incremental, fullEvery: req.body?.fullEvery, actor: req.user.username,
      });
      logAudit({ actor: req.user, action: `${type}.backup.configure`, target: resourceLabel(numericVmid), status: "success", detail: { schedule: job.schedule, mode, keepLast: job.keepLast, incremental: job.incremental, fullEvery: job.fullEvery, enabled: job.enabled } });
      return res.json({ ok: true, config: kvmBackupConfig(numericVmid) });
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message });
    }
  }
  if (!storage) return res.status(400).json({ error: "storage is required" });
  if (!schedule || !String(schedule).trim()) return res.status(400).json({ error: "schedule is required" });
  if (!["snapshot", "suspend", "stop"].includes(mode)) return res.status(400).json({ error: "mode must be snapshot, suspend or stop" });
  const keep = Number(keepLast);
  if (!Number.isInteger(keep) || keep < 1 || keep > 365) return res.status(400).json({ error: "keepLast must be between 1 and 365" });

  const cfg = {
    schedule: String(schedule).trim(),
    storage,
    vmid: numericVmid,
    mode,
    enabled: enabled ? 1 : 0,
    "prune-backups": `keep-last=${keep}`,
    comment: backupComment(numericVmid),
  };

  try {
    const jobs = await pve.listBackupJobs().catch(() => []);
    const existing = jobs.find((j) => j.comment === backupComment(numericVmid));
    if (existing) await pve.updateBackupJob(existing.id, cfg);
    else await pve.createBackupJob(cfg);
    logAudit({ actor: req.user, action: `${type}.backup.configure`, target: resourceLabel(numericVmid), status: "success", detail: { schedule: cfg.schedule, storage, mode, keepLast: keep, enabled: !!enabled } });
    res.json({ ok: true });
  } catch (err) {
    logAudit({ actor: req.user, action: `${type}.backup.configure`, target: resourceLabel(numericVmid), status: "failure", detail: { error: err.message } });
    res.status(502).json({ error: err.message });
  }
});

// DELETE the managed backup schedule for a guest.
router.delete("/resources/:type/:vmid/backup", async (req, res) => {
  const { type } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;
  if (providerName(numericVmid) === "kvm") {
    deleteKvmBackupJob(numericVmid);
    logAudit({ actor: req.user, action: `${type}.backup.remove`, target: resourceLabel(numericVmid), status: "success" });
    return res.json({ ok: true });
  }
  try {
    const jobs = await pve.listBackupJobs().catch(() => []);
    const existing = jobs.find((j) => j.comment === backupComment(numericVmid));
    if (existing) await pve.deleteBackupJob(existing.id);
    logAudit({ actor: req.user, action: `${type}.backup.remove`, target: resourceLabel(numericVmid), status: "success" });
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST run an immediate backup now.
router.post("/resources/:type/:vmid/backup/run", async (req, res) => {
  const { type } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;
  const { storage, mode = "snapshot" } = req.body || {};
  if (providerName(numericVmid) === "kvm") {
    try {
      // "Back up now" follows the saved schedule's retention and chain settings,
      // unless the request says otherwise.
      const job = getKvmBackupJob(numericVmid);
      const incremental = req.body?.incremental ?? job?.incremental ?? false;
      const fullEvery = checkFullEvery(req.body?.fullEvery ?? job?.fullEvery);
      startKvmBackup(numericVmid, { mode, keepLast: job?.keepLast || null, incremental: !!incremental, fullEvery, trigger: "manual", actor: req.user });
      logAudit({ actor: req.user, action: `${type}.backup.run`, target: resourceLabel(numericVmid), status: "success", detail: { mode, incremental: !!incremental } });
      return res.status(202).json({ ok: true, queued: true });
    } catch (err) {
      return res.status(err.status || 502).json({ error: err.message });
    }
  }
  if (!storage) return res.status(400).json({ error: "storage is required" });
  try {
    await pve.runBackup({ vmid: numericVmid, storage, mode });
    logAudit({ actor: req.user, action: `${type}.backup.run`, target: resourceLabel(numericVmid), status: "success", detail: { storage, mode } });
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// --- Backup sets: list / delete / restore (KVM; Proxmox lists come later) ---

function rejectProxmoxBackupSets(res, id) {
  if (providerName(id) === "kvm") return false;
  res.status(400).json({ error: "Listing and restoring Proxmox backups is not available in Nexus Forge yet; use the Proxmox UI." });
  return true;
}

router.get("/resources/:type/:vmid/backups", async (req, res) => {
  const { type } = req.params;
  const id = toResourceId(req.params.vmid);
  if (id == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, id))) return;
  if (rejectProxmoxBackupSets(res, id)) return;
  try {
    res.json({ ...(await kvmListBackups({ vmid: id })), ...kvmBackupStatus(id), browsing: browseSessions(id) });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Copy the guest's backups to its host's off-site target now (runs in the background).
router.post("/resources/:type/:vmid/backups/offsite-sync", async (req, res) => {
  const { type } = req.params;
  const id = toResourceId(req.params.vmid);
  if (id == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, id))) return;
  if (rejectProxmoxBackupSets(res, id)) return;
  try {
    startOffsiteSync(id, { actor: req.user });
    res.status(202).json({ ok: true, queued: true });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

router.delete("/resources/:type/:vmid/backups/:backupId", async (req, res) => {
  const { type, backupId } = req.params;
  const id = toResourceId(req.params.vmid);
  if (id == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!isBackupId(backupId)) return res.status(400).json({ error: "Invalid backup id" });
  if (!(await assertCanManage(req, res, type, id))) return;
  if (rejectProxmoxBackupSets(res, id)) return;
  try {
    await kvmDeleteBackup({ vmid: id, id: backupId });
    logAudit({ actor: req.user, action: `${type}.backup.delete`, target: resourceLabel(id), status: "success", detail: { backup: backupId } });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Restore. target "replace" (owners and admins): the stopped guest gets the
// backup's disks. target "new" (admins only, since it creates a guest outside
// the request/quota flow): a copy with a new identity, same owner and expiry policy.
// --- File-level restore (KVM): browse a backup set and download files or folders ---

// Shared checks for the file routes: valid ids, may manage the guest, KVM only.
async function fileRouteGuard(req, res) {
  const { type, backupId } = req.params;
  const id = toResourceId(req.params.vmid);
  if (id == null) { res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` }); return null; }
  if (!isBackupId(backupId)) { res.status(400).json({ error: "Invalid backup id" }); return null; }
  if (!(await assertCanManage(req, res, type, id))) return null;
  if (rejectProxmoxBackupSets(res, id)) return null;
  return { id, type, backupId };
}

router.post("/resources/:type/:vmid/backups/:backupId/files/open", async (req, res) => {
  const g = await fileRouteGuard(req, res);
  if (!g) return;
  try {
    const session = await openBrowse({ vmid: g.id, id: g.backupId });
    logAudit({ actor: req.user, action: `${g.type}.backup.browse`, target: resourceLabel(g.id), status: "success", detail: { backup: g.backupId } });
    res.json(session);
  } catch (err) {
    logAudit({ actor: req.user, action: `${g.type}.backup.browse`, target: resourceLabel(g.id), status: "failure", detail: { backup: g.backupId, error: err.message } });
    res.status(err.status || 502).json({ error: err.message });
  }
});

router.get("/resources/:type/:vmid/backups/:backupId/files", async (req, res) => {
  const g = await fileRouteGuard(req, res);
  if (!g) return;
  try {
    res.json(await listBrowse({ vmid: g.id, id: g.backupId, volume: req.query.volume, path: req.query.path || "/" }));
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// A one-time link (valid for a minute) that the browser opens to download.
router.post("/resources/:type/:vmid/backups/:backupId/files/download", async (req, res) => {
  const g = await fileRouteGuard(req, res);
  if (!g) return;
  const volume = String(req.body?.volume || "");
  const filePath = String(req.body?.path || "/");
  if (filePath.includes("\0") || filePath.length > 4096) return res.status(400).json({ error: "Invalid path" });
  const ticket = createDownloadTicket(req.user, { vmid: g.id, type: g.type, id: g.backupId, volume, path: filePath });
  res.json({ url: `/api/backup-files/${ticket}` });
});

router.delete("/resources/:type/:vmid/backups/:backupId/files", async (req, res) => {
  const g = await fileRouteGuard(req, res);
  if (!g) return;
  try {
    await closeBrowse({ vmid: g.id, id: g.backupId });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

router.post("/resources/:type/:vmid/backups/:backupId/restore", async (req, res) => {
  const { type, backupId } = req.params;
  const id = toResourceId(req.params.vmid);
  if (id == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!isBackupId(backupId)) return res.status(400).json({ error: "Invalid backup id" });
  const target = req.body?.target === "replace" ? "replace" : "new";
  if (target === "new" && req.user.role !== "admin") {
    return res.status(403).json({ error: "Only admins can restore a backup as a new guest" });
  }
  if (!(await assertCanManage(req, res, type, id))) return;
  if (rejectProxmoxBackupSets(res, id)) return;
  const hostname = req.body?.hostname != null ? String(req.body.hostname).trim() : undefined;
  if (hostname !== undefined && !/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(hostname)) {
    return res.status(400).json({ error: "hostname: letters, digits and '-', up to 63 characters" });
  }
  try {
    const result = await kvmRestoreBackup({ vmid: id, id: backupId, target, hostname, start: req.body?.start !== false });
    if (target === "new") {
      const owner = getOwner(id);
      setOwner(result.vmid, { username: owner?.username || req.user.username, hostname: result.hostname });
      const exp = getExpiry(id);
      if (exp) setDefaultExpiry(result.vmid, { setBy: req.user.username, ttlDays: exp.ttlDays, type: "vm" });
    }
    logAudit({
      actor: req.user,
      action: `${type}.backup.restore`,
      target: resourceLabel(id),
      status: "success",
      detail: { backup: backupId, target, newVmid: target === "new" ? result.vmid : undefined },
    });
    res.json({ ok: true, vmid: result.vmid, name: result.name || null, downloaded: result.downloaded || [] });
  } catch (err) {
    logAudit({ actor: req.user, action: `${type}.backup.restore`, target: resourceLabel(id), status: "failure", detail: { backup: backupId, target, error: err.message } });
    res.status(err.status || 502).json({ error: err.message });
  }
});

// --- Console ---
// Issue a one-time ticket for /ws/console (noVNC). Same visibility gate as the
// other management actions. For Proxmox the VNC password is returned too.
router.post("/resources/:type/:vmid/console", async (req, res) => {
  const { type } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (type !== "vm" && type !== "container") return res.status(400).json({ error: `Invalid type: ${type}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;
  try {
    const provider = providerName(numericVmid);
    let pveSession = null;
    if (provider === "proxmox") pveSession = await pve.createVncProxy({ vmid: numericVmid, type });
    const ticket = issueConsoleTicket({
      vmid: numericVmid,
      provider,
      pve: pveSession,
      actor: { username: req.user.username, role: req.user.role },
    });
    res.json({ path: `/ws/console?ticket=${encodeURIComponent(ticket)}`, password: pveSession?.ticket || null, provider });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// --- Tags ---
// Visibility/ownership tags (user-*, group-*) gate who can see a resource, so
// they're never stripped by a manual edit — only "descriptive" tags (env, name,
// app, and any custom ones) are managed here.
const PROTECTED_TAG = (t) => t.startsWith("user-") || t.startsWith("group-");

// Requested packages for a VMID, taken from its provisioning job (best-effort).
function appTagsForVmid(vmid) {
  try {
    const job = listJobs().find((j) => (j.resources || []).some((r) => String(r.vmid) === String(vmid)));
    const pkgs = job?.payload?.packages || job?.payload?.packageSelection?.effective || [];
    return pkgs.map((p) => `app-${sanitizeTag(p)}`).filter((t) => t !== "app-");
  } catch { return []; }
}

function jobFor(vmid) {
  return listJobs().find((j) => (j.resources || []).some((r) => String(r.vmid) === String(vmid)));
}

// PUT descriptive tags (protected user-/group- tags are preserved).
router.put("/resources/:type/:vmid/tags", async (req, res) => {
  const { type } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;

  const incoming = Array.isArray(req.body?.tags) ? req.body.tags.map((t) => sanitizeTag(t)).filter(Boolean) : null;
  if (!incoming) return res.status(400).json({ error: "tags array is required" });

  try {
    const existing = parseTags(await hypervisorFor(numericVmid).getResourceTags({ vmid: numericVmid, type }));
    const preserved = existing.filter(PROTECTED_TAG);
    const merged = Array.from(new Set([...preserved, ...incoming]));
    await hypervisorFor(numericVmid).setTags({ vmid: numericVmid, type, tags: merged });
    logAudit({ actor: req.user, action: `${type}.tag.set`, target: resourceLabel(numericVmid), status: "success", detail: { tags: incoming } });
    res.json({ ok: true, tags: merged });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST auto-tag: derive tags from the VM name, its environment and the apps it
// was provisioned with, then merge them onto the existing tags.
router.post("/resources/:type/:vmid/autotag", async (req, res) => {
  const { type } = req.params;
  const numericVmid = toResourceId(req.params.vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${req.params.vmid}` });
  if (!(await assertCanManage(req, res, type, numericVmid))) return;

  try {
    const existing = parseTags(await hypervisorFor(numericVmid).getResourceTags({ vmid: numericVmid, type }));
    const job = jobFor(numericVmid);
    const owner = getOwner(numericVmid);
    const name = req.body?.name || owner?.hostname || job?.resources?.find((r) => String(r.vmid) === String(numericVmid))?.hostname;

    const generated = [];
    const nm = sanitizeTag(name || "");
    if (nm) generated.push(`name-${nm}`);
    // Only add an env tag if one isn't already present.
    if (!existing.some((t) => t.startsWith("env-")) && job?.payload?.environment) {
      generated.push(envTag(job.payload.environment));
    }
    generated.push(...appTagsForVmid(numericVmid));

    const merged = Array.from(new Set([...existing, ...generated]));
    await hypervisorFor(numericVmid).setTags({ vmid: numericVmid, type, tags: merged });
    logAudit({ actor: req.user, action: `${type}.tag.auto`, target: resourceLabel(numericVmid), status: "success", detail: { added: generated } });
    res.json({ ok: true, tags: merged, added: generated });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// --- Renew / extend expiry ---
// Non-admins (owners) always create a renew request that admins/approvers must
// approve. Admins may still extend immediately (ops shortcut) OR submit a renew
// request via { requireApproval: true }.
router.post("/resources/:type/:vmid/extend", async (req, res) => {
  const { type, vmid } = req.params;
  if (type !== "vm" && type !== "container") {
    return res.status(400).json({ error: `Invalid type: ${type}` });
  }
  const numericVmid = toResourceId(vmid);
  if (numericVmid == null) return res.status(400).json({ error: `Invalid resource id: ${vmid}` });
  const isAdmin = req.user.role === "admin";
  const isReviewer = canReviewDeployments(req.user.role);
  if (!isAdmin) {
    const owner = getOwner(numericVmid);
    if (!owner || owner.username !== req.user.username) {
      return res.status(403).json({ error: "You can only renew resources you own" });
    }
  }

  const days = req.body?.days != null ? Number(req.body.days) : undefined;
  if (days !== undefined && (!Number.isFinite(days) || days <= 0)) {
    return res.status(400).json({ error: "days must be a positive number" });
  }
  const ttlDays = days && Number.isFinite(days) ? Math.round(days) : 30;

  // Force approval path for owners; admins default to immediate unless asked.
  const requireApproval = !isAdmin || req.body?.requireApproval === true;
  if (requireApproval) {
    // Avoid duplicate pending renews for the same VM.
    const pending = listProvisionRequests(req.user).find((r) =>
      r.kind === "renew"
      && r.status === "pending_approval"
      && String(r.payload?.vmid) === String(numericVmid)
    );
    if (pending) {
      return res.status(409).json({
        error: `A renewal request is already pending (${pending.id})`,
        request: pending,
      });
    }

    const hostname = getOwner(numericVmid)?.hostname || resourceLabel(numericVmid);
    const result = await submitProvisionRequest({
      kind: "renew",
      payload: {
        type,
        vmid: numericVmid,
        days: ttlDays,
        hostname,
      },
      requestedBy: req.user.username,
      source: "portal",
      forceApproval: true,
    });
    logAudit({
      actor: req.user,
      action: "resource.renew_request",
      target: resourceLabel(numericVmid),
      status: "success",
      detail: { requestId: result.request.id, days: ttlDays },
    });
    return res.status(202).json({
      ok: true,
      pendingApproval: true,
      request: result.request,
      message: isReviewer
        ? "Renewal submitted for approval (including your own reviewer queue)."
        : "Renewal submitted — an admin or deployment approver must approve it.",
    });
  }

  const record = extendExpiry(numericVmid, { days: ttlDays, setBy: req.user.username });
  logAudit({
    actor: req.user,
    action: "resource.extend",
    target: resourceLabel(numericVmid),
    status: "success",
    detail: { expiresAt: record.expiresAt, days: ttlDays },
  });
  res.json({ ok: true, expiresAt: record.expiresAt, pendingApproval: false });
});

// --- Expiry reminders ---
// Resources owned by the caller whose decommission date falls within the
// reminder window (default 7 days) — including any already past due. Drives the
// daily "will be decommissioned in N days" toast with its Renew button. Admins
// see every expiring resource so they can act on anyone's behalf.
router.get("/notifications/expiring", (req, res) => {
  const withinDays = Math.min(Math.max(1, Number(req.query.withinDays) || 7), 60);
  const cutoff = Date.now() + withinDays * 86400_000;
  const isAdmin = req.user.role === "admin";
  const expiries = allExpiries();

  const items = [];
  for (const [vmid, rec] of Object.entries(expiries)) {
    const at = new Date(rec.expiresAt).getTime();
    if (!Number.isFinite(at) || at > cutoff) continue; // outside the reminder window
    const owner = getOwner(vmid);
    if (!isAdmin && owner?.username !== req.user.username) continue;
    const ms = at - Date.now();
    items.push({
      vmid: toResourceId(vmid),
      type: rec.type || "vm",
      name: owner?.hostname || `VMID ${vmid}`,
      owner: owner?.username || null,
      expiresAt: rec.expiresAt,
      expired: ms <= 0,
      daysLeft: Math.ceil(ms / 86400_000),
    });
  }

  items.sort((a, b) => a.daysLeft - b.daysLeft);
  res.json(items);
});

export default router;
