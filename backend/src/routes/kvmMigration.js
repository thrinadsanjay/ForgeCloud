import { Router } from "express";
import { requireAuth, requireAdmin } from "../middleware/auth.js";
import { toResourceId, resourceLabel } from "../providers/index.js";
import { isKvmRef } from "../providers/refs.js";
import { checkMigration, startKvmMigration, migrationStatus } from "../services/kvmMigrationService.js";
import { logAudit } from "../services/auditService.js";

// Moving KVM guests between hosts (admins).

const router = Router();
const admin = [requireAuth, requireAdmin];

const MODES = new Set(["live", "offline"]);

function kvmId(req, res) {
  const id = toResourceId(req.params.vmid);
  if (id == null || !isKvmRef(id)) {
    res.status(400).json({ error: "Only KVM guests can be migrated between hosts here" });
    return null;
  }
  return id;
}

function modeOf(v) {
  if (v == null || v === "") return null;
  if (!MODES.has(v)) throw Object.assign(new Error('mode must be "live" or "offline"'), { status: 400 });
  return v;
}

router.get("/resources/vm/:vmid/migration/check", ...admin, async (req, res) => {
  const id = kvmId(req, res);
  if (!id) return;
  try {
    res.json(await checkMigration({ vmid: id, targetHostId: String(req.query.target || ""), mode: modeOf(req.query.mode) }));
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

router.get("/resources/vm/:vmid/migration", ...admin, (req, res) => {
  const id = kvmId(req, res);
  if (!id) return;
  res.json(migrationStatus(id));
});

router.post("/resources/vm/:vmid/migrate", ...admin, async (req, res) => {
  const id = kvmId(req, res);
  if (!id) return;
  const body = req.body || {};
  try {
    const opts = {
      targetHostId: String(body.targetHostId || ""),
      mode: modeOf(body.mode),
      moveBackups: body.moveBackups !== false,
      start: typeof body.start === "boolean" ? body.start : null,
    };
    const { ok, to } = await startKvmMigration(id, opts, req.user);
    logAudit({ actor: req.user, action: "vm.migrate.start", target: resourceLabel(id), status: "success", detail: opts });
    res.status(202).json({ ok, to });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

export default router;
