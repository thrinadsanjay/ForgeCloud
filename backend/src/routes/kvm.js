import { Router } from "express";
import { requireAuth, requireAdmin } from "../middleware/auth.js";
import { logAudit } from "../services/auditService.js";
import {
  listKvmHosts,
  getKvmHost,
  createKvmHost,
  updateKvmHost,
  deleteKvmHost,
  sanitizeKvmHost,
  pinHostKey,
  setTemplateMeta,
} from "../providers/kvm/kvmHostStore.js";
import * as kvm from "../providers/kvm/kvmDriver.js";
import { probeFingerprint, disconnect, HostKeyMismatchError } from "../providers/kvm/sshExec.js";
import { planEvacuation, startEvacuation, evacuationStatus, stopEvacuation } from "../services/kvmEvacuation.js";

// Admin → KVM hosts: register libvirt hosts, pin their SSH host key, run the
// pre-flight check and name the base images offered as VM templates.

const router = Router();
const CONNECTION_FIELDS = ["address", "port", "sshUser", "sshPrivateKey", "hostKeySha256", "libvirtUri"];
router.use("/admin/kvm-hosts", requireAuth, requireAdmin);

function fail(res, err) {
  res.status(err.status || 502).json({ error: err.message, code: err.code || undefined });
}

function hostOr404(req, res) {
  const host = getKvmHost(req.params.id);
  if (!host) {
    res.status(404).json({ error: "KVM host not found" });
    return null;
  }
  return host;
}

router.get("/admin/kvm-hosts", (_req, res) => {
  res.json(listKvmHosts().map((h) => ({ ...sanitizeKvmHost(h), evacuation: evacuationStatus(h.id)?.state || null })));
});

router.post("/admin/kvm-hosts", (req, res) => {
  try {
    const host = createKvmHost(req.body || {});
    logAudit({ actor: req.user, action: "kvm.host.create", target: host.name, status: "success", detail: { address: host.address } });
    res.status(201).json(sanitizeKvmHost(host));
  } catch (err) { fail(res, err); }
});

router.put("/admin/kvm-hosts/:id", (req, res) => {
  try {
    const cur = getKvmHost(req.params.id);
    const prev = cur ? { ...cur } : null; // updateKvmHost changes the record in place
    const before = prev?.maintenance;
    if (prev && req.body?.maintenance === false && evacuationStatus(prev.id)?.state === "running") {
      return res.status(409).json({ error: "This host is being evacuated. Stop the evacuation before ending maintenance mode." });
    }
    const host = updateKvmHost(req.params.id, req.body || {});
    // Only reconnect when how we connect changed: a running migration or
    // backup uses the pooled connection.
    if (!prev || CONNECTION_FIELDS.some((k) => prev[k] !== host[k])) disconnect(host.id);
    logAudit({ actor: req.user, action: "kvm.host.update", target: host.name, status: "success" });
    if (before !== undefined && before !== host.maintenance) {
      logAudit({ actor: req.user, action: host.maintenance ? "kvm.host.maintenance.on" : "kvm.host.maintenance.off", target: host.name, status: "success" });
    }
    res.json(sanitizeKvmHost(host));
  } catch (err) { fail(res, err); }
});

router.delete("/admin/kvm-hosts/:id", (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
  if (evacuationStatus(host.id)?.state === "running") {
    return res.status(409).json({ error: "This host is being evacuated. Stop the evacuation first." });
  }
  disconnect(host.id);
  deleteKvmHost(host.id);
  logAudit({ actor: req.user, action: "kvm.host.delete", target: host.name, status: "success" });
  res.json({ ok: true });
});

// Test connection. With no pinned key yet, the presented fingerprint is
// returned; pass { acceptFingerprint } to pin it (trust on first use).
router.post("/admin/kvm-hosts/:id/test", async (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
  try {
    const fingerprint = await probeFingerprint(host);
    if (!host.hostKeySha256) {
      const accept = String(req.body?.acceptFingerprint || "");
      if (accept !== fingerprint) {
        disconnect(host.id);
        return res.json({ ok: false, needsTrust: true, fingerprint });
      }
      pinHostKey(host.id, fingerprint);
      logAudit({ actor: req.user, action: "kvm.host.trust", target: host.name, status: "success", detail: { fingerprint } });
    }
    const info = await kvm.testConnection(host);
    res.json({ ok: true, fingerprint, ...info });
  } catch (err) {
    disconnect(host.id);
    if (err instanceof HostKeyMismatchError) return res.status(409).json({ ok: false, error: err.message, code: err.code });
    res.json({ ok: false, error: err.message });
  }
});

// Forget the pinned key (the host was reinstalled); the next test asks again.
router.post("/admin/kvm-hosts/:id/forget-key", (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
  disconnect(host.id);
  pinHostKey(host.id, "");
  logAudit({ actor: req.user, action: "kvm.host.forget_key", target: host.name, status: "success" });
  res.json({ ok: true });
});

router.get("/admin/kvm-hosts/:id/check", async (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
  try { res.json({ checks: await kvm.hostCheck(host) }); } catch (err) { fail(res, err); }
});

router.get("/admin/kvm-hosts/:id/overview", async (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
  try {
    const [stats, pools, networks, guests] = await Promise.all([
      kvm.hostStats(host),
      kvm.listPools(host).catch(() => []),
      kvm.listNetworks(host).catch(() => []),
      kvm.listHostGuests(host).catch(() => []),
    ]);
    res.json({ stats, pools, networks, guests: guests.length, running: guests.filter((g) => g.status === "running").length });
  } catch (err) { fail(res, err); }
});

// Base images in the template pool, with the metadata an admin attached.
router.get("/admin/kvm-hosts/:id/templates", async (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
  try {
    const vols = await kvm.listTemplateVolumes(host);
    res.json(vols.map((v) => ({ ...v, meta: host.templates?.[v.name] || null })));
  } catch (err) { fail(res, err); }
});

// Name a base image (osName) to offer it as a template; an empty osName hides it.
router.put("/admin/kvm-hosts/:id/templates/:volume", (req, res) => {
  try {
    const host = setTemplateMeta(req.params.id, req.params.volume, req.body || {});
    logAudit({ actor: req.user, action: "kvm.template.set", target: `${host.name}/${req.params.volume}`, status: "success", detail: req.body || {} });
    res.json(sanitizeKvmHost(host));
  } catch (err) { fail(res, err); }
});

// --- Maintenance: move every guest off a host ---

router.get("/admin/kvm-hosts/:id/evacuation/plan", async (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
  try {
    res.json(await planEvacuation(host.id, { targetHostId: String(req.query.target || "") }));
  } catch (err) { fail(res, err); }
});

router.get("/admin/kvm-hosts/:id/evacuation", (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
  res.json({ evacuation: evacuationStatus(host.id) });
});

router.post("/admin/kvm-hosts/:id/evacuate", async (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
  try {
    res.status(202).json({ evacuation: await startEvacuation(host.id, { targetHostId: String(req.body?.targetHostId || "") }, req.user) });
  } catch (err) { fail(res, err); }
});

router.post("/admin/kvm-hosts/:id/evacuation/stop", (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
  try {
    const evacuation = stopEvacuation(host.id);
    logAudit({ actor: req.user, action: "kvm.host.evacuate.stop", target: host.name, status: "success" });
    res.json({ evacuation });
  } catch (err) { fail(res, err); }
});

export default router;
