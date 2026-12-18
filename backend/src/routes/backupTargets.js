import { Router } from "express";
import { requireAuth, requireAdmin } from "../middleware/auth.js";
import { logAudit } from "../services/auditService.js";
import {
  listBackupTargets, getBackupTarget, createBackupTarget, updateBackupTarget, deleteBackupTarget,
  sanitizeBackupTarget, testBackupTarget, validateBackupTarget,
} from "../services/backupTargetStore.js";
import { listKvmHosts } from "../providers/kvm/kvmHostStore.js";

// Admin → KVM hosts → Off-site targets: S3-compatible buckets that KVM hosts
// copy their backup sets to.

const router = Router();
router.use("/admin/backup-targets", requireAuth, requireAdmin);

const fail = (res, err) => res.status(err.status || 502).json({ error: err.message });
const usedBy = (id) => listKvmHosts().filter((h) => h.offsiteTargetId === id).map((h) => h.name);

router.get("/admin/backup-targets", (_req, res) => {
  res.json(listBackupTargets().map((t) => ({ ...sanitizeBackupTarget(t), usedBy: usedBy(t.id) })));
});

router.post("/admin/backup-targets", (req, res) => {
  try {
    const t = createBackupTarget(req.body || {});
    logAudit({ actor: req.user, action: "backup.target.create", target: t.name, status: "success", detail: { endpoint: t.endpoint || "aws", bucket: t.bucket } });
    res.status(201).json(sanitizeBackupTarget(t));
  } catch (err) { fail(res, err); }
});

router.put("/admin/backup-targets/:id", (req, res) => {
  try {
    const t = updateBackupTarget(req.params.id, req.body || {});
    logAudit({ actor: req.user, action: "backup.target.update", target: t.name, status: "success" });
    res.json(sanitizeBackupTarget(t));
  } catch (err) { fail(res, err); }
});

router.delete("/admin/backup-targets/:id", (req, res) => {
  const t = getBackupTarget(req.params.id);
  if (!t) return res.status(404).json({ error: "Backup target not found" });
  const hosts = usedBy(t.id);
  if (hosts.length) return res.status(409).json({ error: `Still used by ${hosts.join(", ")}. Pick another target for those hosts first.` });
  deleteBackupTarget(t.id);
  logAudit({ actor: req.user, action: "backup.target.delete", target: t.name, status: "success" });
  res.json({ ok: true });
});

// Test a saved target, or unsaved settings from the form (secret falls back to the saved one).
router.post("/admin/backup-targets/:id/test", async (req, res) => {
  try {
    const saved = req.params.id === "new" ? null : getBackupTarget(req.params.id);
    if (req.params.id !== "new" && !saved) return res.status(404).json({ error: "Backup target not found" });
    const form = req.body && Object.keys(req.body).length ? validateBackupTarget(req.body, { partial: !!saved }) : {};
    const t = { id: `test-${saved?.id || "new"}`, region: "us-east-1", prefix: "", forcePathStyle: true, endpoint: "", ...(saved || {}), ...form };
    if (!t.secretAccessKey) return res.status(400).json({ error: "A secret key is required" });
    res.json(await testBackupTarget(t));
  } catch (err) { fail(res, err); }
});

export default router;
