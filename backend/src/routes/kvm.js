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

// Admin → KVM hosts: register libvirt hosts, pin their SSH host key, run the
// pre-flight check and name the base images offered as VM templates.

const router = Router();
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
  res.json(listKvmHosts().map(sanitizeKvmHost));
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
    const host = updateKvmHost(req.params.id, req.body || {});
    disconnect(host.id);
    logAudit({ actor: req.user, action: "kvm.host.update", target: host.name, status: "success" });
    res.json(sanitizeKvmHost(host));
  } catch (err) { fail(res, err); }
});

router.delete("/admin/kvm-hosts/:id", (req, res) => {
  const host = hostOr404(req, res);
  if (!host) return;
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

export default router;
