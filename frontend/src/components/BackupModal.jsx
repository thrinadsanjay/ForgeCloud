import { useCallback, useEffect, useRef, useState } from "react";
import {
  getBackupConfig, saveBackupConfig, deleteBackupConfig, runBackupNow,
  listBackupSets, deleteBackupSet, restoreBackupSet, syncBackupsOffsite,
  listPveArchives, restorePveArchive, deletePveArchive,
} from "../api/client.js";
import { useDialog } from "./DialogProvider.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import Toggle from "./Toggle.jsx";
import BackupFileBrowser from "./BackupFileBrowser.jsx";

const errMsg = (e) => e.response?.data?.error || e.message;

function fmtSize(b) {
  if (b == null) return "—";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i ? 1 : 0)} ${u[i]}`;
}

// Backup ids are UTC stamps (20261217T190015Z): show them in the browser's time.
function fmtStamp(id) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(id || "");
  if (!m) return id;
  return new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]))
    .toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString() : "—");

const RUNNING_LABEL = { backup: "Backing up", restore: "Restoring", "off-site copy": "Copying off-site", download: "Downloading" };

const STATE_BADGE = { complete: "badge-running", running: "badge-warn", incomplete: "badge-neutral" };

const DAYS = [
  { id: "mon", label: "Monday" }, { id: "tue", label: "Tuesday" }, { id: "wed", label: "Wednesday" },
  { id: "thu", label: "Thursday" }, { id: "fri", label: "Friday" }, { id: "sat", label: "Saturday" },
  { id: "sun", label: "Sunday" },
];

// Turn form controls into a Proxmox calendar schedule string.
function buildSchedule({ frequency, day, time }) {
  return frequency === "weekly" ? `${day} ${time}` : time;
}

// Best-effort parse of an existing schedule back into the controls.
function parseSchedule(schedule) {
  const s = String(schedule || "").trim();
  let m = /^(\d{2}:\d{2})$/.exec(s);
  if (m) return { frequency: "daily", day: "mon", time: m[1] };
  m = /^(mon|tue|wed|thu|fri|sat|sun)\s+(\d{2}:\d{2})$/i.exec(s);
  if (m) return { frequency: "weekly", day: m[1].toLowerCase(), time: m[2] };
  return null;
}

// Proxmox: vzdump archives of this guest on the node's backup storages.
function PveArchives({ type, vmid, isAdmin, confirm, onChanged }) {
  const [list, setList] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const load = useCallback(() => listPveArchives(vmid, type === "lxc" ? "lxc" : "vm")
    .then(setList).catch((e) => { setList([]); setError(errMsg(e)); }), [type, vmid]);
  useEffect(() => { load(); }, [load]);

  const restore = async (a) => {
    if (!(await confirm({ title: "Restore as a new guest", message: `Restore the archive from ${fmtTime(a.createdAt)} as a new guest with the next free VMID? This guest is not changed.`, confirmLabel: "Restore" }))) return;
    setBusy(a.volid); setError(""); setNotice("");
    try {
      const r = await restorePveArchive({ volid: a.volid, type: a.subtype === "lxc" ? "lxc" : "qemu" });
      setNotice(`Restored as guest ${r.vmid}.`);
      onChanged?.();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const remove = async (a) => {
    if (!(await confirm({ title: "Delete backup", message: `Delete the archive from ${fmtTime(a.createdAt)} (${a.volid})? This can't be undone.`, confirmLabel: "Delete", tone: "danger" }))) return;
    setBusy(a.volid); setError(""); setNotice("");
    try {
      await deletePveArchive(a.volid);
      setNotice("Backup deleted.");
      await load();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="backup-sets" style={{ marginTop: 18 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
        <h4 style={{ margin: 0 }}>Backups</h4>
        <button type="button" className="btn btn-ghost btn-sm" onClick={load} disabled={!!busy}>Refresh</button>
      </div>
      {error && <div className="login-error" style={{ marginBottom: 8 }}>{error}</div>}
      {notice && <div className="set-notice" style={{ marginBottom: 8 }}>{notice}</div>}
      {list == null ? <div className="empty">Loading…</div> : list.length === 0 ? <div className="empty">No backups of this guest on the node's backup storages.</div> : (
        <div style={{ overflowX: "auto" }}>
          <table className="table table-dense">
            <thead><tr><th>Taken</th><th>Size</th><th>Storage</th><th /></tr></thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.volid} title={a.notes || a.volid}>
                  <td style={{ whiteSpace: "nowrap" }}>{fmtTime(a.createdAt)}{a.protected && <span className="badge badge-neutral" style={{ marginLeft: 6 }}>protected</span>}</td>
                  <td style={{ whiteSpace: "nowrap" }}>{fmtSize(a.size)}</td>
                  <td className="mono" style={{ fontSize: 12 }}>{a.storage}</td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    {isAdmin && <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => restore(a)}>{busy === a.volid ? "Working…" : "Restore as new…"}</button>}
                    <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy || a.protected} onClick={() => remove(a)}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>To restore over this guest, use the Proxmox UI.</div>
        </div>
      )}
    </div>
  );
}

export default function BackupModal({ resource, onClose, onChanged }) {
  const { type, vmid, name } = resource;
  const { confirm } = useDialog();
  const { isAdmin } = useAuth();

  const [storages, setStorages] = useState([]);
  const [form, setForm] = useState({
    enabled: true, storage: "", frequency: "daily", day: "mon", time: "02:00", keepLast: 3, mode: "snapshot",
    incremental: true, fullEvery: 7,
  });
  const [rawSchedule, setRawSchedule] = useState(""); // shown when we can't parse it
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // KVM only: Nexus Forge runs these backups itself, so it can show status and the backup sets.
  const [kvm, setKvm] = useState(null); // { timeZone, nextRunAt, lastRun, running }
  const [sets, setSets] = useState(null);
  const [offsite, setOffsite] = useState(null); // { target, keepLast, error } when the host copies off-site
  const [lastOffsite, setLastOffsite] = useState(null);
  const [restore, setRestore] = useState(null); // { id, target, hostname, start }
  const [browse, setBrowse] = useState(null); // { id, label } while the file browser is open
  const isKvm = !!kvm;

  const loadSets = useCallback(() => listBackupSets(type, vmid)
    .then((r) => {
      setSets(r.backups || []);
      setOffsite(r.offsite || null);
      setLastOffsite(r.lastOffsite || null);
      setKvm((k) => (k ? { ...k, running: r.running, lastRun: r.lastRun } : k));
      return r;
    })
    .catch((e) => setError(errMsg(e))), [type, vmid]);

  useEffect(() => {
    setLoading(true);
    getBackupConfig(type, vmid)
      .then(({ config, storages: st, provider, timeZone, running, lastRun }) => {
        setStorages(st || []);
        if (provider === "kvm") {
          setKvm({ timeZone, running, lastRun, nextRunAt: config?.nextRunAt || null, config });
          if (st?.length) loadSets();
        }
        const firstStorage = st?.[0]?.storage || "";
        if (config) {
          const parsed = parseSchedule(config.schedule);
          setRawSchedule(parsed ? "" : config.schedule);
          setForm((f) => ({
            ...f,
            enabled: config.enabled,
            storage: config.storage || firstStorage,
            mode: config.mode || "snapshot",
            keepLast: config.keepLast || 3,
            incremental: config.incremental ?? f.incremental,
            fullEvery: config.fullEvery || f.fullEvery,
            ...(parsed || {}),
          }));
        } else {
          setForm((f) => ({ ...f, storage: firstStorage }));
        }
        setError("");
      })
      .catch((e) => setError(e.response?.data?.error || e.message))
      .finally(() => setLoading(false));
  }, [type, vmid, loadSets]);

  // While a backup or restore of this guest runs, refresh the list every few seconds.
  const running = kvm?.running;
  const pollRef = useRef(null);
  useEffect(() => {
    if (!running) return undefined;
    pollRef.current = setInterval(loadSets, 4000);
    return () => clearInterval(pollRef.current);
  }, [running, loadSets]);

  const upd = (k) => (e) => {
    const v = e.target.type === "number" ? Number(e.target.value) : e.target.value;
    setForm((f) => ({ ...f, [k]: v }));
  };

  const save = async () => {
    setBusy("save"); setError(""); setNotice("");
    try {
      const r = await saveBackupConfig(type, vmid, {
        enabled: form.enabled,
        storage: form.storage,
        schedule: buildSchedule(form),
        mode: form.mode,
        keepLast: Number(form.keepLast),
        ...(isKvm ? { incremental: form.incremental, fullEvery: Number(form.fullEvery) } : {}),
      });
      if (isKvm) setKvm((k) => ({ ...k, nextRunAt: r.config?.nextRunAt || null, config: r.config }));
      setNotice("Backup schedule saved.");
    } catch (e) {
      setError(e.response?.data?.error || e.message);
    } finally {
      setBusy("");
    }
  };

  const remove = async () => {
    if (!(await confirm({ title: "Remove backup schedule", message: "Remove the scheduled backup for this resource?", confirmLabel: "Remove", tone: "danger" }))) return;
    setBusy("remove"); setError(""); setNotice("");
    try {
      await deleteBackupConfig(type, vmid);
      if (isKvm) setKvm((k) => ({ ...k, nextRunAt: null, config: null }));
      setNotice(isKvm ? "Backup schedule removed. Existing backups are kept." : "Backup schedule removed.");
    } catch (e) {
      setError(e.response?.data?.error || e.message);
    } finally {
      setBusy("");
    }
  };

  const runNow = async () => {
    if (!form.storage) { setError("Pick a storage first."); return; }
    setBusy("run"); setError(""); setNotice("");
    try {
      await runBackupNow(type, vmid, {
        storage: form.storage,
        mode: form.mode,
        ...(isKvm ? { incremental: form.incremental, fullEvery: Number(form.fullEvery) } : {}),
      });
      if (isKvm) {
        setNotice("Backup started. It runs in the background; the list below updates when it's done.");
        setKvm((k) => ({ ...k, running: { kind: "backup", state: "queued" } }));
      } else {
        setNotice("Backup started — it runs in the background on Proxmox.");
      }
    } catch (e) {
      setError(e.response?.data?.error || e.message);
    } finally {
      setBusy("");
    }
  };

  const syncNow = async () => {
    setBusy("sync"); setError(""); setNotice("");
    try {
      await syncBackupsOffsite(type, vmid);
      setNotice(`Copying backups to "${offsite?.target}" in the background.`);
      setKvm((k) => ({ ...k, running: { kind: "backup", state: "off-site copy" } }));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const removeSet = async (id) => {
    const set = sets?.find((b) => b.id === id);
    const where = set?.local && set?.offsite ? " from this host and from the off-site bucket" : set?.offsite && !set?.local ? " from the off-site bucket" : "";
    if (!(await confirm({ title: "Delete backup", message: `Delete the backup from ${fmtStamp(id)}${where}? This can't be undone.`, confirmLabel: "Delete", tone: "danger" }))) return;
    setBusy(`del:${id}`); setError(""); setNotice("");
    try {
      await deleteBackupSet(type, vmid, id);
      setNotice("Backup deleted.");
      await loadSets();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const doRestore = async () => {
    const r = restore;
    if (r.target === "replace" && !(await confirm({
      title: "Restore over this guest",
      message: `Replace the disks of ${name} with the backup from ${fmtStamp(r.id)}? Its current disks and all its snapshots are deleted. The guest must be stopped.`,
      confirmLabel: "Replace disks",
      tone: "danger",
    }))) return;
    setBusy("restore"); setError(""); setNotice("");
    try {
      const body = { target: r.target, start: r.start };
      if (r.target === "new" && r.hostname.trim()) body.hostname = r.hostname.trim();
      const res = await restoreBackupSet(type, vmid, r.id, body);
      setRestore(null);
      const fetched = res.downloaded?.length
        ? ` ${res.downloaded.length} backup set${res.downloaded.length === 1 ? " was" : "s were"} fetched from the off-site bucket first.`
        : "";
      setNotice((r.target === "new"
        ? `Restored as a new guest${res.name ? ` (${res.name})` : ""}. It appears in the list with the same owner.`
        : `${name} now runs from the backup of ${fmtStamp(r.id)}.`) + fetched);
      onChanged?.();
      await loadSets();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy("");
    }
  };

  const working = !!busy;
  // With an off-site target the state column says where each complete set is stored.
  const showCopies = !!offsite || !!sets?.some((b) => b.offsite);
  const noStorageMessage = isKvm
    ? (isAdmin
      ? "This KVM host has no backup directory. Set one under Admin → KVM hosts to turn on backups."
      : "Backups aren't turned on for this KVM host. Ask an admin to set a backup directory.")
    : "No backup-capable storage found on the node. Add one in Proxmox first.";

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className={`modal-card ch-modal${isKvm ? " backup-modal-kvm" : ""}`} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Configure backup — <span className="mono">{name}</span></h3>
          <button className="ds-close" onClick={onClose} aria-label="Close">×</button>
        </div>

        <div className="modal-body">
          {error && <div className="login-error" style={{ marginBottom: 12 }}>{error}</div>}
          {notice && <div className="set-notice" style={{ marginBottom: 12 }}>{notice}</div>}

          {loading ? (
            <div className="empty">Loading…</div>
          ) : storages.length === 0 ? (
            <div className="empty">{noStorageMessage}</div>
          ) : (
            <form className="ch-form" onSubmit={(e) => { e.preventDefault(); save(); }}>
              <div className="set-row set-row-toggle" style={{ margin: "0 0 14px" }}>
                <div className="set-row-label">
                  <label>Scheduled backups enabled</label>
                </div>
                <Toggle
                  variant="ok"
                  checked={form.enabled}
                  onChange={(v) => setForm((f) => ({ ...f, enabled: v }))}
                />
              </div>

              {isKvm ? (
                <div className="field">
                  <label>Backup directory</label>
                  <div className="mono muted" style={{ fontSize: 12.5 }}>{storages[0]?.path}</div>
                </div>
              ) : (
                <div className="field">
                  <label>Storage</label>
                  <select className="ch-input" value={form.storage} onChange={upd("storage")}>
                    {storages.map((s) => <option key={s.storage} value={s.storage}>{s.storage}</option>)}
                  </select>
                </div>
              )}

              <div className="provision-field-grid">
                <div className="field">
                  <label>Frequency</label>
                  <select className="ch-input" value={form.frequency} onChange={upd("frequency")}>
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                  </select>
                </div>
                <div className="field">
                  <label>Time{isKvm && kvm.timeZone ? <span className="muted"> ({kvm.timeZone})</span> : null}</label>
                  <input className="ch-input" type="time" value={form.time} onChange={upd("time")} />
                </div>
              </div>

              {form.frequency === "weekly" && (
                <div className="field">
                  <label>Day of week</label>
                  <select className="ch-input" value={form.day} onChange={upd("day")}>
                    {DAYS.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
                  </select>
                </div>
              )}

              <div className="provision-field-grid">
                <div className="field">
                  <label>Keep last</label>
                  <input className="ch-input" type="number" min="1" max="365" value={form.keepLast} onChange={upd("keepLast")} />
                </div>
                <div className="field">
                  <label>Mode</label>
                  <select className="ch-input" value={form.mode} onChange={upd("mode")}>
                    <option value="snapshot">Snapshot (no downtime)</option>
                    <option value="suspend">Suspend</option>
                    <option value="stop">Stop</option>
                  </select>
                </div>
              </div>

              {isKvm && (
                <div className="set-row set-row-toggle" style={{ margin: "0 0 10px" }}>
                  <div className="set-row-label">
                    <label>Incremental backups</label>
                    <div className="muted" style={{ fontSize: 12 }}>
                      Copy only what changed since the last backup. Applies to live (snapshot-mode) backups of a running guest.
                      Reverting a snapshot or restoring over the guest makes the next backup a full one.
                    </div>
                  </div>
                  <Toggle variant="ok" checked={form.incremental} onChange={(v) => setForm((f) => ({ ...f, incremental: v }))} />
                </div>
              )}
              {isKvm && form.incremental && (
                <div className="field">
                  <label>Full backup every</label>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <input className="ch-input" style={{ maxWidth: 90 }} type="number" min="1" max="60" value={form.fullEvery} onChange={upd("fullEvery")} />
                    <span className="muted" style={{ fontSize: 12 }}>backups (shorter chains restore faster; retention keeps whole chains)</span>
                  </div>
                </div>
              )}

              {isKvm && (
                <div className="muted" style={{ fontSize: 12, margin: "0 0 12px", lineHeight: 1.6 }} data-testid="backup-status">
                  {kvm.running
                    ? <div><span className="badge badge-warn">{RUNNING_LABEL[kvm.running.kind] || "Backing up"}</span> {kvm.running.state || "running"}…</div>
                    : null}
                  {kvm.config?.enabled && kvm.nextRunAt && <div>Next run: {fmtTime(kvm.nextRunAt)}</div>}
                  {(kvm.lastRun || kvm.config?.lastRunAt) && (() => {
                    const lr = kvm.lastRun || { at: kvm.config.lastRunAt, status: kvm.config.lastStatus, error: kvm.config.lastError };
                    return (
                      <div>
                        Last run: {fmtTime(lr.at)} —{" "}
                        {lr.status === "ok"
                          ? <span className="badge badge-running">OK</span>
                          : <span className="badge badge-danger" title={lr.error}>Failed</span>}
                        {lr.status !== "ok" && lr.error && <div className="mono" style={{ fontSize: 11.5 }}>{lr.error}</div>}
                      </div>
                    );
                  })()}
                </div>
              )}

              {rawSchedule && (
                <p className="muted" style={{ marginTop: 0, marginBottom: 12, fontSize: 12 }}>
                  Current schedule <span className="mono">{rawSchedule}</span> — saving will replace it with your selection above.
                </p>
              )}

              <div className="modal-actions" style={{ justifyContent: "space-between" }}>
                <button type="button" className="btn btn-ghost btn-sm" disabled={working || !!kvm?.running} onClick={runNow}>
                  {busy === "run" ? "Starting…" : "Back up now"}
                </button>
                <div style={{ display: "flex", gap: 10 }}>
                  <button type="button" className="btn btn-danger btn-sm" disabled={working} onClick={remove}>
                    {busy === "remove" ? "Removing…" : "Remove"}
                  </button>
                  <button className="btn btn-primary" disabled={working || !form.storage}>
                    {busy === "save" ? "Saving…" : "Save schedule"}
                  </button>
                </div>
              </div>
            </form>
          )}

          {!isKvm && !loading && !error && (
            <PveArchives type={type} vmid={vmid} isAdmin={isAdmin} confirm={confirm} onChanged={onChanged} />
          )}

          {isKvm && storages.length > 0 && (
            <div className="backup-sets" style={{ marginTop: 18 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <h4 style={{ margin: 0 }}>Backups</h4>
                <div style={{ display: "flex", gap: 6 }}>
                  {offsite && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={syncNow} disabled={working || !!kvm.running}
                      title={`Upload any backups missing from "${offsite.target}"`}>
                      {busy === "sync" ? "Starting…" : "Copy off-site now"}
                    </button>
                  )}
                  <button type="button" className="btn btn-ghost btn-sm" onClick={loadSets} disabled={working}>Refresh</button>
                </div>
              </div>
              {offsite && (
                <div className="muted" style={{ fontSize: 12, marginBottom: 8, lineHeight: 1.6 }} data-testid="offsite-status">
                  Off-site copies go to <strong>{offsite.target}</strong> (keeps the last {offsite.keepLast}).
                  {lastOffsite && (
                    <>
                      {" "}Last copy: {fmtTime(lastOffsite.at)} —{" "}
                      {lastOffsite.status === "ok"
                        ? <span className="badge badge-running">OK</span>
                        : <span className="badge badge-danger" title={lastOffsite.error}>Failed</span>}
                      {lastOffsite.status === "ok" && (lastOffsite.uploaded?.length || lastOffsite.pruned?.length)
                        ? <span> ({[
                          lastOffsite.uploaded?.length ? `${lastOffsite.uploaded.length} uploaded` : "",
                          lastOffsite.pruned?.length ? `${lastOffsite.pruned.length} pruned` : "",
                        ].filter(Boolean).join(", ")})</span>
                        : null}
                    </>
                  )}
                  {lastOffsite?.status !== "ok" && (lastOffsite?.error || offsite.error) && (
                    <div className="mono" style={{ fontSize: 11.5 }}>{lastOffsite?.error || offsite.error}</div>
                  )}
                  {!lastOffsite && offsite.error && <div className="login-error" style={{ marginTop: 4 }}>Can't list the bucket: {offsite.error}</div>}
                </div>
              )}
              {sets == null ? (
                <div className="empty">Loading…</div>
              ) : sets.length === 0 ? (
                <div className="empty">No backups yet. Use "Back up now" or save a schedule.</div>
              ) : (
                <div style={{ overflowX: "auto" }}>
                <table className="table table-dense backup-sets-table">
                  <thead>
                    <tr><th>Taken</th><th>Type</th><th>Size</th><th>{showCopies ? "Stored on" : "State"}</th><th /></tr>
                  </thead>
                  <tbody>
                    {sets.map((b) => (
                      <tr key={b.id} data-testid={`backup-${b.id}`}>
                        <td title={b.id} style={{ whiteSpace: "nowrap" }}>{fmtStamp(b.id)}</td>
                        <td title={b.parent ? `Builds on the backup of ${fmtStamp(b.parent)}` : (b.mode ? `${b.mode} mode` : "")}>
                          {b.kind === "incremental" ? "Incremental" : (b.complete ? "Full" : "—")}
                          {b.mode && b.mode !== "snapshot" ? <span className="muted"> · {b.mode}</span> : null}
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>{fmtSize(b.sizeBytes)}</td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          {showCopies && b.state === "complete" ? (
                            <>
                              {b.local && <span className="badge badge-neutral" title="Complete copy in the host's backup directory">Host</span>}
                              {b.offsite && <span className="badge badge-running" style={{ marginLeft: b.local ? 4 : 0 }} title="Complete copy in the off-site bucket">Off-site</span>}
                            </>
                          ) : (
                            <span className={`badge ${STATE_BADGE[b.state] || "badge-neutral"}`}>{b.state}</span>
                          )}
                        </td>
                        <td style={{ textAlign: "right", whiteSpace: "nowrap", paddingLeft: 0 }}>
                          {b.state === "complete" && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={working}
                              title="Browse the files in this backup and download some of them"
                              onClick={() => setBrowse({ id: b.id, label: fmtStamp(b.id) })}
                            >
                              Files…
                            </button>
                          )}
                          {b.state === "complete" && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={working || !!kvm.running}
                              onClick={() => setRestore({ id: b.id, target: isAdmin ? "new" : "replace", hostname: "", start: true })}
                            >
                              Restore…
                            </button>
                          )}
                          {b.state !== "running" && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={working || !!kvm.running || b.dependents > 0}
                              title={b.dependents > 0 ? `${b.dependents} newer incremental backup(s) build on this one` : undefined}
                              onClick={() => removeSet(b.id)}
                            >
                              {busy === `del:${b.id}` ? "Deleting…" : "Delete"}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              )}

              {restore && (
                <div className="restore-panel" style={{ marginTop: 12, padding: 12, border: "1px solid var(--line)", borderRadius: 8 }}>
                  <strong>Restore the backup from {fmtStamp(restore.id)}</strong>
                  {sets?.find((b) => b.id === restore.id)?.local === false && (
                    <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                      This backup is only off-site: it is downloaded to the host first, which can take a while.
                    </div>
                  )}
                  <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
                    {isAdmin && (
                      <label style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                        <input type="radio" name="restore-target" checked={restore.target === "new"} onChange={() => setRestore((r) => ({ ...r, target: "new" }))} />
                        <span>
                          As a new guest
                          <div className="muted" style={{ fontSize: 12 }}>A copy with its own disks, MAC, machine-id and hostname. Same owner and expiry policy as {name}.</div>
                        </span>
                      </label>
                    )}
                    <label style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                      <input type="radio" name="restore-target" checked={restore.target === "replace"} onChange={() => setRestore((r) => ({ ...r, target: "replace" }))} />
                      <span>
                        Over this guest
                        <div className="muted" style={{ fontSize: 12 }}>Stop {name} first. Its current disks and all its snapshots are deleted.</div>
                      </span>
                    </label>
                    {restore.target === "new" && (
                      <div className="field" style={{ margin: 0 }}>
                        <label>Hostname (optional)</label>
                        <input
                          className="ch-input mono"
                          value={restore.hostname}
                          placeholder={`${name}-restore`}
                          onChange={(e) => setRestore((r) => ({ ...r, hostname: e.target.value }))}
                        />
                      </div>
                    )}
                    <Toggle variant="ok" checked={restore.start} onChange={(v) => setRestore((r) => ({ ...r, start: v }))} label="Start the guest after restoring" />
                  </div>
                  <div className="modal-actions" style={{ justifyContent: "flex-end", marginTop: 10 }}>
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busy === "restore"} onClick={() => setRestore(null)}>Cancel</button>
                    <button type="button" className={`btn btn-sm ${restore.target === "replace" ? "btn-danger" : "btn-primary"}`} disabled={working} onClick={doRestore}>
                      {busy === "restore" ? "Restoring…" : "Restore"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {browse && (
        <div onClick={(e) => e.stopPropagation()}>
          <BackupFileBrowser resource={resource} backup={browse} onClose={() => setBrowse(null)} />
        </div>
      )}
    </div>
  );
}
