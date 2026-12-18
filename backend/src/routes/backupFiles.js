import { Router } from "express";
import { logAudit } from "../services/auditService.js";
import { resourceLabel } from "../providers/index.js";
import { redeemDownloadTicket, resolveDownload } from "../providers/kvm/kvmFileRestore.js";

// Downloads from a browsed KVM backup. The browser opens the link directly, so
// there is no Authorization header: the one-time ticket from
// POST /resources/:type/:vmid/backups/:id/files/download is the credential.
// Mounted before the routers that require a bearer token.

const router = Router();

// Header-safe file name, plus the full UTF-8 name per RFC 6266.
function disposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

router.get("/backup-files/:ticket", async (req, res) => {
  const t = redeemDownloadTicket(req.params.ticket);
  if (!t) return res.status(410).type("text/plain").send("This download link has expired. Start the download again.");
  const { vmid, type, id, volume, path } = t.args;
  const audit = (status, detail) => logAudit({
    actor: t.user, action: `${type}.backup.file.download`, target: resourceLabel(vmid), status, detail: { backup: id, volume, path, ...detail },
  });
  let dl;
  try {
    dl = await resolveDownload({ vmid, id, volume, path });
  } catch (err) {
    audit("failure", { error: err.message });
    return res.status(err.status || 502).type("text/plain").send(err.message);
  }
  let stream;
  try {
    stream = await dl.open();
  } catch (err) {
    audit("failure", { error: err.message });
    return res.status(502).type("text/plain").send(err.message);
  }
  res.setHeader("Content-Type", dl.kind === "dir" ? "application/gzip" : "application/octet-stream");
  res.setHeader("Content-Disposition", disposition(dl.name));
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (dl.kind === "file") res.setHeader("Content-Length", String(dl.size));
  audit("success", { kind: dl.kind, size: dl.size ?? null });
  stream.on("error", (err) => {
    console.warn(`[file-restore] download of ${path} failed: ${err.message}`);
    res.destroy(err);
  });
  res.on("close", () => { if (!stream.destroyed) stream.destroy(); });
  stream.pipe(res);
});

export default router;
