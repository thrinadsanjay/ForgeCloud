import { useCallback, useEffect, useMemo, useState } from "react";
import { getBackupOverview, restoreKvmBackupFrom, deleteKvmBackupAt, restorePveArchive, deletePveArchive } from "../api/client.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useDialog } from "../components/DialogProvider.jsx";
import { useToast } from "../components/ToastProvider.jsx";
import BackupModal from "../components/BackupModal.jsx";
import Toggle from "../components/Toggle.jsx";

// One place for backups across Proxmox and KVM: which guests are protected,
// how the last runs went, where the copies are, and (admins) backups of guests
// that no longer exist, which can be restored as new guests on any KVM host.

const errMsg = (e) => e.response?.data?.error || e.message;

function fmtSize(b) {
  if (!b) return "—";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i ? 1 : 0)} ${u[i]}`;
}

// KVM set ids are UTC stamps; Proxmox gives ISO times.
function toDate(x) {
  if (!x) return null;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(x);
  return m ? new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : new Date(x);
}
const fmtWhen = (x) => {
  const d = toDate(x);
  return d ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";
};
function ago(x) {
  const d = toDate(x);
  if (!d) return "";
  const h = (Date.now() - d.getTime()) / 3.6e6;
  if (h < 1) return "within the hour";
  if (h < 48) return `${Math.round(h)} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

function scheduleText(s) {
  if (!s) return null;
  const when = /^(mon|tue|wed|thu|fri|sat|sun)\s/i.test(s.schedule) ? `Weekly ${s.schedule}` : /^\d{2}:\d{2}$/.test(s.schedule) ? `Daily ${s.schedule}` : s.schedule;
  return [when, s.keepLast ? `keep ${s.keepLast}` : null, s.incremental ? "incremental" : null].filter(Boolean).join(" · ");
}

const ProviderBadge = ({ provider }) => (
  <span className={`provider-badge provider-badge-${provider === "kvm" ? "kvm" : "proxmox"}`}>{provider === "kvm" ? "KVM" : "Proxmox"}</span>
);

function OrphanRestore({ orphan, hosts, onDone, onCancel }) {
  const { success } = useToast();
  const isKvm = orphan.provider === "kvm";
  const choices = isKvm ? orphan.sets.filter((s) => s.complete) : orphan.archives;
  const [pick, setPick] = useState(isKvm ? choices[0]?.id : choices[0]?.volid);
  const [hostId, setHostId] = useState(hosts[0]?.id || "");
  const [hostname, setHostname] = useState("");
  const [start, setStart] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const go = async () => {
    setBusy(true);
    setError("");
    try {
      if (isKvm) {
        const body = { source: orphan.source, uuid: orphan.uuid, id: pick, targetHostId: hostId, start };
        if (hostname.trim()) body.hostname = hostname.trim();
        const r = await restoreKvmBackupFrom(body);
        success("Restored", `${r.name} now runs on ${r.host}${r.fetched?.length ? ` (${r.fetched.length} backup set(s) copied there first)` : ""}.`);
      } else {
        const a = orphan.archives.find((x) => x.volid === pick);
        const r = await restorePveArchive({ volid: pick, type: a?.subtype === "lxc" ? "lxc" : "qemu" });
        success("Restored", `Proxmox guest ${r.vmid} was created from the archive.`);
      }
      onDone();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="restore-panel" style={{ padding: 12, border: "1px solid var(--line)", borderRadius: 8, margin: "6px 0 10px" }}>
      <div style={{ display: "grid", gridTemplateColumns: isKvm ? "1.2fr 1fr 1fr" : "1fr", gap: 10 }}>
        <div className="field" style={{ margin: 0 }}>
          <label>Backup</label>
          <select className="ch-input" value={pick} onChange={(e) => setPick(e.target.value)}>
            {isKvm
              ? choices.map((s) => <option key={s.id} value={s.id}>{fmtWhen(s.id)} · {s.kind === "incremental" ? "incremental" : s.kind === "full" ? "full" : "backup"} · {fmtSize(s.sizeBytes)}</option>)
              : choices.map((a) => <option key={a.volid} value={a.volid}>{fmtWhen(a.createdAt)} · {a.storage} · {fmtSize(a.size)}</option>)}
          </select>
        </div>
        {isKvm && (
          <div className="field" style={{ margin: 0 }}>
            <label>Restore on host</label>
            <select className="ch-input" value={hostId} onChange={(e) => setHostId(e.target.value)}>
              {hosts.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
          </div>
        )}
        {isKvm && (
          <div className="field" style={{ margin: 0 }}>
            <label>Hostname (optional)</label>
            <input className="ch-input mono" value={hostname} placeholder={`${orphan.name || "guest"}-restore`} onChange={(e) => setHostname(e.target.value)} />
          </div>
        )}
      </div>
      <div className="muted" style={{ fontSize: 12, margin: "8px 0" }}>
        {isKvm
          ? `The copy gets a new UUID, MAC address and machine-id, and is owned by you. Sets not yet on the chosen host are copied there first${orphan.source.kind === "offsite" ? " from the bucket" : ""}.`
          : "Proxmox restores the archive as a new guest with the next free VMID."}
      </div>
      {isKvm && <Toggle variant="ok" checked={start} onChange={setStart} label="Start the guest after restoring" />}
      {error && <div className="login-error" style={{ marginTop: 8, whiteSpace: "normal" }}>{error}</div>}
      <div className="modal-actions" style={{ justifyContent: "flex-end", marginTop: 8 }}>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel} disabled={busy}>Cancel</button>
        <button type="button" className="btn btn-primary btn-sm" onClick={go} disabled={busy || !pick || (isKvm && !hostId)}>
          {busy ? "Restoring…" : "Restore"}
        </button>
      </div>
    </div>
  );
}

export default function Backups() {
  const { isAdmin } = useAuth();
  const { confirm } = useDialog();
  const { success, error: toastError } = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("all");
  const [q, setQ] = useState("");
  const [manage, setManage] = useState(null);
  const [restoring, setRestoring] = useState(null); // orphan key

  const load = useCallback(async (fresh = false) => {
    setLoading(true);
    try {
      setData(await getBackupOverview(fresh));
      setError("");
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const guests = data?.guests || [];
  const failed = (g) => g.lastRun && g.lastRun.status !== "ok";
  const unprotected = (g) => !g.schedule?.enabled;
  const stale = (g) => g.schedule?.enabled && (!g.backups.latest || Date.now() - toDate(g.backups.latest) > 8 * 86400e3);

  const shown = useMemo(() => guests
    .filter((g) => filter === "all" || (filter === "unprotected" && unprotected(g)) || (filter === "failed" && (failed(g) || stale(g))))
    .filter((g) => !q || `${g.name} ${g.location}`.toLowerCase().includes(q.toLowerCase())), [guests, filter, q]);

  const totals = useMemo(() => ({
    protected: guests.filter((g) => g.schedule?.enabled).length,
    unprotected: guests.filter(unprotected).length,
    attention: guests.filter((g) => failed(g) || stale(g)).length,
    size: guests.reduce((n, g) => n + (g.backups.sizeBytes || 0), 0),
  }), [guests]);

  const orphanKey = (o) => `${o.provider}:${o.uuid || o.vmid}:${o.source.kind}:${o.source.hostId || o.source.targetId || o.source.label}`;

  const deleteOrphan = async (o) => {
    const what = o.provider === "kvm" ? `all ${o.count} backup(s) of ${o.name || o.uuid} on ${o.source.label}` : `all ${o.count} archive(s) of VMID ${o.vmid}`;
    if (!(await confirm({ title: "Delete backups", message: `Delete ${what}? The guest no longer exists, so this cannot be undone.`, confirmLabel: "Delete", tone: "danger" }))) return;
    try {
      if (o.provider === "kvm") await deleteKvmBackupAt({ source: o.source, uuid: o.uuid, id: "*" });
      else for (const a of o.archives) await deletePveArchive(a.volid);
      success("Backups deleted", `Deleted ${what}.`);
      load(true);
    } catch (e) {
      toastError("Delete failed", errMsg(e));
      load(true);
    }
  };

  const badSources = (data?.sources || []).filter((s) => !s.ok);

  return (
    <div className="page backups-page">
      <div className="page-head">
        <div className="eyebrow">Data protection</div>
        <h1>Backups</h1>
        <p>{isAdmin ? "Backups of every guest" : "Backups of your guests"} on Proxmox and KVM: schedules, last runs and where the copies are.</p>
      </div>

      {error && <div className="login-error" style={{ marginBottom: 12 }}>{error}</div>}
      {badSources.length > 0 && (
        <div className="set-notice" style={{ marginBottom: 12, whiteSpace: "normal" }}>
          {badSources.map((s) => <div key={`${s.kind}:${s.id || s.label}`}><strong>{s.label}</strong> did not answer: {s.error}</div>)}
          {isAdmin && <div className="muted" style={{ fontSize: 12 }}>Backups there are not shown, and guests on a KVM host that did not answer may appear under "Backups of deleted guests".</div>}
        </div>
      )}

      <div className="usage-stat-grid" style={{ marginBottom: 16 }}>
        <div className="usage-stat"><span className="muted">Protected guests</span><strong>{totals.protected} / {guests.length}</strong></div>
        <div className="usage-stat"><span className="muted">Without a schedule</span><strong>{totals.unprotected}</strong></div>
        <div className="usage-stat"><span className="muted">Need attention</span><strong style={{ color: totals.attention ? "var(--danger, #dc2626)" : undefined }}>{totals.attention}</strong></div>
        <div className="usage-stat"><span className="muted">Backup data</span><strong>{fmtSize(totals.size)}</strong></div>
        {isAdmin && <div className="usage-stat"><span className="muted">Deleted guests with backups</span><strong>{new Set((data?.orphans || []).map((o) => o.uuid || `pve:${o.vmid}`)).size}</strong></div>}
      </div>

      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
        <div className="usage-tabs" role="tablist" aria-label="Filter" style={{ margin: 0 }}>
          {[["all", "All"], ["unprotected", "Without schedule"], ["failed", "Need attention"]].map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={filter === id} className={`usage-tab ${filter === id ? "on" : ""}`} onClick={() => setFilter(id)}>{label}</button>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <input className="control-input" style={{ maxWidth: 240 }} aria-label="Search guests" placeholder="Search guests…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => load(true)} disabled={loading}>{loading ? "Loading…" : "Refresh"}</button>
      </div>

      <div className="card" style={{ overflow: "auto" }}>
        <table className="table" data-testid="backup-guests">
          <thead>
            <tr><th>Guest</th><th>Schedule</th><th>Last run</th><th>Backups</th><th>Off-site</th><th /></tr>
          </thead>
          <tbody>
            {loading && !data && <tr><td colSpan={6} className="muted">Loading…</td></tr>}
            {data && shown.length === 0 && <tr><td colSpan={6} className="muted">No guests match.</td></tr>}
            {shown.map((g) => (
              <tr key={g.vmid} data-testid={`bguest-${g.name}`}>
                <td>
                  <strong>{g.name}</strong> <ProviderBadge provider={g.provider} />
                  <div className="muted" style={{ fontSize: 12 }}>{g.location}{g.status ? ` · ${g.status}` : ""}</div>
                </td>
                <td style={{ fontSize: 13 }}>
                  {g.schedule ? (
                    <>
                      {scheduleText(g.schedule)}
                      {!g.schedule.enabled && <span className="badge badge-neutral" style={{ marginLeft: 6 }}>paused</span>}
                    </>
                  ) : g.backupsEnabled ? <span className="badge badge-warn">No schedule</span> : <span className="muted">Backups off on this host</span>}
                </td>
                <td style={{ fontSize: 13 }}>
                  {g.running ? <span className="badge badge-warn">{g.running.kind} {g.running.state || "running"}</span>
                    : g.lastRun ? (
                      <>
                        {g.lastRun.status === "ok" ? <span className="badge badge-running">OK</span> : <span className="badge badge-danger" title={g.lastRun.error}>Failed</span>}
                        <span className="muted"> {ago(g.lastRun.at)}</span>
                        {g.lastRun.status !== "ok" && g.lastRun.error && <div className="mono" style={{ fontSize: 11.5, maxWidth: 280, whiteSpace: "normal" }}>{g.lastRun.error}</div>}
                      </>
                    ) : <span className="muted">—</span>}
                </td>
                <td style={{ fontSize: 13 }}>
                  {g.backups.count ? (
                    <>
                      {g.backups.count} · {fmtSize(g.backups.sizeBytes)}
                      <div className="muted" style={{ fontSize: 12 }}>
                        latest {fmtWhen(g.backups.latest)}
                        {stale(g) && <span className="badge badge-danger" style={{ marginLeft: 6 }}>old</span>}
                      </div>
                    </>
                  ) : <span className="muted">none</span>}
                  {g.listError && <div className="login-error" style={{ fontSize: 11.5 }}>{g.listError}</div>}
                </td>
                <td style={{ fontSize: 13 }}>
                  {g.offsite
                    ? <>{g.offsite.count} <span className="muted">in {g.offsite.target}</span>{g.offsite.count < g.backups.count && <div className="muted" style={{ fontSize: 12 }}>{g.backups.count - g.offsite.count} not copied yet</div>}</>
                    : <span className="muted">—</span>}
                </td>
                <td style={{ textAlign: "right" }}>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setManage({ type: g.type, vmid: g.vmid, name: g.name })}>Manage…</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {isAdmin && (
        <div style={{ marginTop: 26 }} data-testid="backup-orphans">
          <h3 style={{ margin: "0 0 4px", fontSize: 16 }}>Backups of deleted guests</h3>
          <p className="muted" style={{ margin: "0 0 10px", fontSize: 13 }}>
            Backups whose guest no longer exists, on a KVM host, in an off-site bucket, or as Proxmox archives. Restore one as a
            new guest (disaster recovery, or bringing back a deleted guest), or delete the backups to free the space.
          </p>
          {data && data.orphans.length === 0 ? (
            <p className="muted" style={{ fontSize: 13 }}>None.</p>
          ) : (
            <div className="card" style={{ overflow: "auto" }}>
              <table className="table">
                <thead><tr><th>Guest</th><th>Where</th><th>Backups</th><th /></tr></thead>
                <tbody>
                  {(data?.orphans || []).map((o) => {
                    const key = orphanKey(o);
                    return [
                      <tr key={key} data-testid={`orphan-${o.source.kind}`}>
                        <td>
                          <strong>{o.name || (o.provider === "kvm" ? "unknown" : `VMID ${o.vmid}`)}</strong> <ProviderBadge provider={o.provider} />
                          <div className="muted mono" style={{ fontSize: 11.5 }}>{o.uuid || `vmid ${o.vmid}`}</div>
                          {o.uncertain && <div className="muted" style={{ fontSize: 11.5 }}>A KVM host did not answer: this guest may still exist there.</div>}
                        </td>
                        <td style={{ fontSize: 13 }}>
                          {o.source.kind === "offsite" ? "Off-site: " : o.source.kind === "host" ? "Host: " : "Proxmox: "}{o.source.label}
                        </td>
                        <td style={{ fontSize: 13 }}>{o.count} · {fmtSize(o.sizeBytes)}<div className="muted" style={{ fontSize: 12 }}>latest {fmtWhen(o.latest)}</div></td>
                        <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                          <button type="button" className="btn btn-ghost btn-sm" disabled={!o.count || (o.provider === "kvm" && !data.kvmHosts.length)}
                            onClick={() => setRestoring(restoring === key ? null : key)}>Restore…</button>
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => deleteOrphan(o)}>Delete</button>
                        </td>
                      </tr>,
                      restoring === key ? (
                        <tr key={`${key}-restore`}>
                          <td colSpan={4}>
                            <OrphanRestore orphan={o} hosts={data.kvmHosts} onCancel={() => setRestoring(null)} onDone={() => { setRestoring(null); load(true); }} />
                          </td>
                        </tr>
                      ) : null,
                    ];
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {manage && <BackupModal resource={manage} onClose={() => { setManage(null); load(true); }} onChanged={() => load(true)} />}
    </div>
  );
}
