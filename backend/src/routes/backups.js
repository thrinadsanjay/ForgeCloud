import { Router } from "express";
import { requireAuth, requireAdmin } from "../middleware/auth.js";
import { logAudit } from "../services/auditService.js";
import { pve, hypervisorFor, resourceLabel } from "../providers/index.js";
import { backupOverview } from "../services/backupOverview.js";
import { restoreFromSource, deleteFromSource, deleteAllFromSource, isBackupId } from "../providers/kvm/kvmBackup.js";
import { setOwner, getOwner } from "../services/ownershipStore.js";
import { canSeeTags } from "../services/visibility.js";

// The Backups page: every guest's backups across Proxmox and KVM, plus (admins)
// backups of deleted guests, which can be restored as new guests on any host.

const router = Router();
router.use("/backups", requireAuth);

const fail = (res, err) => res.status(err.status || 502).json({ error: err.message });
const HOSTNAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const VOLID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*:[A-Za-z0-9_./-]+$/;

let cache = null; // { key, at, data } - the overview fans out to every host and bucket
const CACHE_MS = 15_000;

router.get("/backups/overview", async (req, res) => {
  const key = req.user.role === "admin" ? "admin" : `u:${req.user.username}`;
  if (req.query.fresh !== "1" && cache?.key === key && Date.now() - cache.at < CACHE_MS) return res.json(cache.data);
  try {
    const data = await backupOverview(req.user);
    cache = { key, at: Date.now(), data };
    res.json(data);
  } catch (err) {
    fail(res, err);
  }
});

function readSource(body) {
  const s = body?.source || {};
  if (s.kind === "host") return { kind: "host", hostId: String(s.hostId || "") };
  if (s.kind === "offsite") return { kind: "offsite", targetId: String(s.targetId || "") };
  return null;
}

// KVM: restore any set (also of a deleted guest) as a new guest on a chosen host.
router.post("/backups/kvm/restore", requireAdmin, async (req, res) => {
  const source = readSource(req.body);
  const { uuid, id, targetHostId } = req.body || {};
  if (!source) return res.status(400).json({ error: "source is required" });
  if (!isBackupId(id)) return res.status(400).json({ error: "Invalid backup id" });
  const hostname = req.body?.hostname ? String(req.body.hostname).trim() : undefined;
  if (hostname !== undefined && !HOSTNAME_RE.test(hostname)) return res.status(400).json({ error: "hostname: letters, digits and '-', up to 63 characters" });
  try {
    const r = await restoreFromSource({ source, uuid, id, targetHostId, hostname, start: req.body?.start !== false });
    setOwner(r.vmid, { username: req.user.username, hostname: r.hostname });
    cache = null;
    logAudit({ actor: req.user, action: "vm.backup.restore", target: r.name, status: "success", detail: { from: `${uuid}/${id}`, source, host: r.host, newVmid: r.vmid, fetched: r.fetched } });
    res.json({ ok: true, vmid: r.vmid, name: r.name, host: r.host, fetched: r.fetched });
  } catch (err) {
    logAudit({ actor: req.user, action: "vm.backup.restore", target: `${uuid}/${id}`, status: "failure", detail: { source, error: err.message } });
    fail(res, err);
  }
});

router.post("/backups/kvm/delete", requireAdmin, async (req, res) => {
  const source = readSource(req.body);
  const { uuid, id } = req.body || {};
  if (!source) return res.status(400).json({ error: "source is required" });
  try {
    const ids = id === "*" ? await deleteAllFromSource({ source, uuid }) : (await deleteFromSource({ source, uuid, id }), [id]);
    cache = null;
    logAudit({ actor: req.user, action: "vm.backup.delete", target: uuid, status: "success", detail: { source, ids } });
    res.json({ ok: true, deleted: ids });
  } catch (err) {
    fail(res, err);
  }
});

// Proxmox: who may act on an archive. Admins always; others only for a guest they can see.
async function canUseArchive(req, res, vmid, type = "vm") {
  if (req.user.role === "admin") return true;
  const tags = vmid != null ? await hypervisorFor(vmid).getResourceTags({ vmid, type }).catch(() => null) : null;
  if (tags != null && canSeeTags(tags, req.user)) return true;
  res.status(403).json({ error: "You can only manage backups of resources assigned to you or your group" });
  return false;
}

router.get("/backups/pve/:vmid", async (req, res) => {
  const vmid = Number(req.params.vmid);
  if (!Number.isInteger(vmid) || vmid < 100) return res.status(400).json({ error: "Invalid VMID" });
  if (!(await canUseArchive(req, res, vmid, req.query.type === "lxc" ? "lxc" : "vm"))) return;
  try {
    const storages = await pve.listBackupStorages({});
    const lists = await Promise.all(storages.map((s) => pve.listBackupArchives({ storage: s.storage, vmid }).catch(() => [])));
    const archives = lists.flat().filter((a) => a.vmid === vmid).sort((a, b) => (b.ctime || 0) - (a.ctime || 0))
      .map((a) => ({ ...a, createdAt: a.ctime ? new Date(a.ctime * 1000).toISOString() : null }));
    res.json({ archives });
  } catch (err) {
    fail(res, err);
  }
});

// Proxmox: restore an archive as a new guest (admins: it bypasses requests and quotas).
router.post("/backups/pve/restore", requireAdmin, async (req, res) => {
  const volid = String(req.body?.volid || "");
  if (!VOLID_RE.test(volid)) return res.status(400).json({ error: "Invalid archive id" });
  const type = req.body?.type === "lxc" ? "lxc" : "qemu";
  const storage = req.body?.storage ? String(req.body.storage) : null;
  if (storage && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(storage)) return res.status(400).json({ error: "Invalid storage" });
  try {
    const vmid = Number(await pve.getNextVmid());
    await pve.restoreBackupArchive({ volid, type, vmid, storage });
    const from = pve.vmidFromArchive(volid);
    const owner = from != null ? getOwner(from) : null;
    setOwner(vmid, { username: owner?.username || req.user.username });
    cache = null;
    logAudit({ actor: req.user, action: `${type === "lxc" ? "lxc" : "vm"}.backup.restore`, target: resourceLabel(vmid), status: "success", detail: { archive: volid, newVmid: vmid } });
    res.json({ ok: true, vmid });
  } catch (err) {
    logAudit({ actor: req.user, action: "vm.backup.restore", target: volid, status: "failure", detail: { error: err.message } });
    fail(res, err);
  }
});

router.post("/backups/pve/delete", async (req, res) => {
  const volid = String(req.body?.volid || "");
  if (!VOLID_RE.test(volid)) return res.status(400).json({ error: "Invalid archive id" });
  const vmid = pve.vmidFromArchive(volid);
  if (!(await canUseArchive(req, res, vmid, /vzdump-lxc-/.test(volid) ? "lxc" : "vm"))) return;
  try {
    await pve.deleteBackupArchive({ storage: volid.split(":")[0], volid });
    cache = null;
    logAudit({ actor: req.user, action: "vm.backup.delete", target: vmid != null ? resourceLabel(vmid) : volid, status: "success", detail: { archive: volid } });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

export default router;
