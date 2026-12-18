import { useCallback, useEffect, useState } from "react";
import { openBackupFiles, listBackupFiles, backupFileDownloadUrl, closeBackupFiles } from "../api/client.js";

// File-level restore: browse one KVM backup set and download files, or whole
// folders as .tar.gz. Opening starts a small libguestfs helper VM on the KVM
// host that reads the backup's disks read-only; it is stopped when this closes.

const errMsg = (e) => e.response?.data?.error || e.message;

function fmtSize(b) {
  if (b == null) return "";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i ? 1 : 0)} ${u[i]}`;
}

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

// Resolve a symlink target the way the guest would, relative to the folder it is in.
export function resolveLink(dir, target) {
  const parts = (target.startsWith("/") ? target : `${dir}/${target}`).split("/");
  const out = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return `/${out.join("/")}`;
}

const joinPath = (dir, name) => (dir === "/" ? `/${name}` : `${dir}/${name}`);
const ICON = { dir: "📁", file: "📄", link: "🔗", other: "▫️" };

export default function BackupFileBrowser({ resource, backup, onClose }) {
  const { type, vmid, name } = resource;
  const [session, setSession] = useState(null);
  const [opening, setOpening] = useState(true);
  const [elapsed, setElapsed] = useState(0);
  const [volume, setVolume] = useState("");
  const [path, setPath] = useState("/");
  const [listing, setListing] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [downloading, setDownloading] = useState("");

  // Open the backup once; close the session (and the helper VM) when the browser closes.
  useEffect(() => {
    let alive = true;
    const t0 = Date.now();
    const tick = setInterval(() => setElapsed(Math.round((Date.now() - t0) / 1000)), 1000);
    openBackupFiles(type, vmid, backup.id)
      .then((s) => {
        if (!alive) return;
        setSession(s);
        setVolume(s.volumes[0]?.id || "");
      })
      .catch((e) => alive && setError(errMsg(e)))
      .finally(() => { clearInterval(tick); if (alive) setOpening(false); });
    return () => {
      alive = false;
      clearInterval(tick);
      // Close even if the open is still running: the server waits for it.
      closeBackupFiles(type, vmid, backup.id).catch(() => {});
    };
  }, [type, vmid, backup.id]);

  const load = useCallback(async (vol, p) => {
    setLoading(true);
    setError("");
    try {
      const r = await listBackupFiles(type, vmid, backup.id, vol, p);
      setListing(r);
      setPath(r.path);
      setFilter("");
      return true;
    } catch (e) {
      setError(errMsg(e));
      return false;
    } finally {
      setLoading(false);
    }
  }, [type, vmid, backup.id]);

  useEffect(() => {
    if (session && volume) load(volume, "/");
  }, [session, volume, load]);

  const download = async (p, label) => {
    setDownloading(p);
    setError("");
    try {
      const url = await backupFileDownloadUrl(type, vmid, backup.id, volume, p);
      const a = document.createElement("a");
      a.href = url;
      a.download = "";
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      setError(`${label}: ${errMsg(e)}`);
    } finally {
      setTimeout(() => setDownloading(""), 1500);
    }
  };

  // A symlink: open its target if it is a folder, otherwise download the target file.
  const followLink = async (entry) => {
    const target = resolveLink(path, entry.target);
    setLoading(true);
    try {
      const r = await listBackupFiles(type, vmid, backup.id, volume, target);
      setListing(r);
      setPath(r.path);
      setFilter("");
      setError("");
    } catch (e) {
      if (e.response?.data?.error === "Not a folder") download(target, entry.name);
      else setError(`${entry.name} → ${entry.target}: ${errMsg(e)}`);
    } finally {
      setLoading(false);
    }
  };

  const crumbs = path === "/" ? [] : path.slice(1).split("/");
  const entries = (listing?.entries || []).filter((e) => !filter || e.name.toLowerCase().includes(filter.toLowerCase()));
  const vol = session?.volumes.find((v) => v.id === volume);

  return (
    <div className="modal-overlay" onClick={onClose} style={{ zIndex: 1100 }}>
      <div className="modal-card ch-modal backup-files" style={{ maxWidth: 880, width: "96vw" }} onClick={(e) => e.stopPropagation()} data-testid="backup-files">
        <div className="modal-header">
          <h3>Files in the backup of <span className="mono">{name}</span> <span className="muted" style={{ fontWeight: 400, fontSize: 14 }}>· {backup.label}</span></h3>
          <button type="button" className="ds-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="modal-body">
          {opening && (
            <div className="empty" style={{ lineHeight: 1.6 }}>
              Opening the backup… {elapsed}s
              <div className="muted" style={{ fontSize: 12.5 }}>
                A small helper VM on the KVM host reads the backup's disks, read-only. This takes a few seconds, or up to
                a minute on hosts without hardware virtualization. Backups kept only off-site are downloaded first.
              </div>
            </div>
          )}
          {error && <div className="login-error" style={{ marginBottom: 10, whiteSpace: "normal" }}>{error}</div>}

          {session && (
            <>
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
                {session.volumes.length > 1 ? (
                  <select className="ch-input" style={{ maxWidth: 260 }} value={volume} onChange={(e) => setVolume(e.target.value)}>
                    {session.volumes.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                  </select>
                ) : (
                  <span className="badge badge-neutral" title={vol?.device}>{vol?.label}</span>
                )}
                <nav className="mono" style={{ fontSize: 13, display: "flex", flexWrap: "wrap", gap: 2, alignItems: "center" }} aria-label="Path">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => load(volume, "/")} disabled={loading}>/</button>
                  {crumbs.map((c, i) => (
                    <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
                      <button type="button" className="btn btn-ghost btn-sm" disabled={loading}
                        onClick={() => load(volume, `/${crumbs.slice(0, i + 1).join("/")}`)}>{c}</button>
                      {i < crumbs.length - 1 && <span className="muted">/</span>}
                    </span>
                  ))}
                </nav>
                <span style={{ flex: 1 }} />
                <input className="ch-input" style={{ maxWidth: 180 }} placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} />
                <button type="button" className="btn btn-ghost btn-sm" disabled={!!downloading || loading}
                  onClick={() => download(path, path === "/" ? "This volume" : path)} title="Download this folder as .tar.gz">
                  {downloading === path ? "Starting…" : "Download folder"}
                </button>
              </div>
              {session.failed?.length > 0 && (
                <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                  Could not mount {session.failed.join(", ")} from the guest's fstab; those folders look empty.
                </div>
              )}
              <div style={{ maxHeight: "58vh", overflow: "auto", border: "1px solid var(--line)", borderRadius: 8 }}>
                <table className="table table-dense" style={{ margin: 0 }}>
                  <thead style={{ position: "sticky", top: 0, background: "var(--surface, #fff)", zIndex: 1 }}>
                    <tr><th>Name</th><th style={{ width: 100 }}>Size</th><th style={{ width: 170 }}>Modified</th><th style={{ width: 90 }} /></tr>
                  </thead>
                  <tbody>
                    {path !== "/" && (
                      <tr>
                        <td colSpan={4}>
                          <button type="button" className="btn btn-ghost btn-sm" disabled={loading}
                            onClick={() => load(volume, path.split("/").slice(0, -1).join("/") || "/")}>↑ Up</button>
                        </td>
                      </tr>
                    )}
                    {loading && !listing && <tr><td colSpan={4} className="muted">Loading…</td></tr>}
                    {listing && entries.length === 0 && <tr><td colSpan={4} className="muted">{filter ? "No match." : "Empty folder."}</td></tr>}
                    {entries.map((e) => {
                      const p = joinPath(path, e.name);
                      const clickable = e.type === "dir" || e.type === "link";
                      return (
                        <tr key={e.name} data-testid={`file-${e.name}`}>
                          <td style={{ wordBreak: "break-all" }}>
                            <span aria-hidden="true" style={{ marginRight: 6 }}>{ICON[e.type]}</span>
                            {clickable ? (
                              <button type="button" className="linklike" disabled={loading}
                                style={{ background: "none", border: 0, padding: 0, color: "var(--accent, #c2410c)", cursor: "pointer", font: "inherit", textAlign: "left" }}
                                onClick={() => (e.type === "dir" ? load(volume, p) : followLink(e))}>
                                {e.name}
                              </button>
                            ) : e.name}
                            {e.type === "link" && <span className="muted mono" style={{ fontSize: 11.5 }}> → {e.target}</span>}
                          </td>
                          <td style={{ whiteSpace: "nowrap" }}>{fmtSize(e.size)}</td>
                          <td style={{ whiteSpace: "nowrap" }} className="muted">{fmtTime(e.mtime)}</td>
                          <td style={{ textAlign: "right" }}>
                            {(e.type === "file" || e.type === "dir") && !e.unreadableName && (
                              <button type="button" className="btn btn-ghost btn-sm" disabled={!!downloading}
                                title={e.type === "dir" ? "Download as .tar.gz" : "Download"}
                                onClick={() => download(p, e.name)}>
                                {downloading === p ? "…" : "Download"}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {listing?.truncated && (
                <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>Only the first {listing.entries.length} entries are shown. Use "Download folder" to get everything.</div>
              )}
              <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
                Read-only view of the backup. Links that point to absolute paths are followed inside the backup. The helper VM
                stops when you close this window, or after 15 minutes without use.
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
