import { useState } from "react";
import {
  createBackupTargetAdmin,
  updateBackupTargetAdmin,
  deleteBackupTargetAdmin,
  testBackupTargetAdmin,
} from "../api/client.js";
import { useDialog } from "../components/DialogProvider.jsx";
import { useToast } from "../components/ToastProvider.jsx";
import Toggle from "../components/Toggle.jsx";

// Admin → KVM hosts → Off-site backup targets. S3-compatible buckets (AWS S3,
// MinIO, Ceph RGW, Backblaze B2, Wasabi…) that KVM hosts copy their backup sets
// to. Nexus Forge streams the files host → portal → bucket, so the hosts never
// see the bucket credentials.

const errMsg = (e) => e.response?.data?.error || e.message;

const emptyForm = () => ({
  name: "",
  endpoint: "",
  region: "us-east-1",
  bucket: "",
  prefix: "",
  accessKeyId: "",
  secretAccessKey: "",
  forcePathStyle: true,
  keepLast: 14,
  enabled: true,
});

const fromTarget = (t) => ({
  name: t.name,
  endpoint: t.endpoint || "",
  region: t.region || "us-east-1",
  bucket: t.bucket,
  prefix: t.prefix || "",
  accessKeyId: t.accessKeyId || "",
  secretAccessKey: "",
  forcePathStyle: t.forcePathStyle !== false,
  keepLast: t.keepLast || 14,
  enabled: t.enabled !== false,
});

function payloadOf(form) {
  const p = { ...form, keepLast: Number(form.keepLast) || 14 };
  if (!p.secretAccessKey) delete p.secretAccessKey; // blank keeps the saved secret
  return p;
}

export default function BackupTargetsSection({ targets, onChanged }) {
  const { confirm, alert } = useDialog();
  const { success, error: toastError, info } = useToast();
  const [editing, setEditing] = useState(null); // null | 'new' | target
  const [form, setForm] = useState(emptyForm());
  const [busy, setBusy] = useState("");
  const [testResult, setTestResult] = useState(null); // { ok, detail }
  const [rowTest, setRowTest] = useState({}); // id -> { testing, ok, detail }

  const upd = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const openNew = () => { setForm(emptyForm()); setTestResult(null); setEditing("new"); };
  const openEdit = (t) => { setForm(fromTarget(t)); setTestResult(null); setEditing(t); };

  const testForm = async () => {
    setBusy("test");
    setTestResult(null);
    try {
      const r = await testBackupTargetAdmin(editing === "new" ? null : editing.id, payloadOf(form));
      setTestResult({ ok: true, detail: `Bucket reachable and writable (${r.ms} ms).` });
    } catch (e) {
      setTestResult({ ok: false, detail: errMsg(e) });
    } finally {
      setBusy("");
    }
  };

  const testRow = async (t) => {
    setRowTest((s) => ({ ...s, [t.id]: { testing: true } }));
    try {
      const r = await testBackupTargetAdmin(t.id);
      setRowTest((s) => ({ ...s, [t.id]: { ok: true, detail: `OK · ${r.ms} ms` } }));
    } catch (e) {
      setRowTest((s) => ({ ...s, [t.id]: { ok: false, detail: errMsg(e) } }));
    }
  };

  const save = async (e) => {
    e.preventDefault();
    setBusy("save");
    const wasNew = editing === "new";
    try {
      const saved = wasNew
        ? await createBackupTargetAdmin(payloadOf(form))
        : await updateBackupTargetAdmin(editing.id, payloadOf(form));
      setEditing(null);
      await onChanged();
      success(wasNew ? "Off-site target added" : "Off-site target updated",
        wasNew ? `Pick "${saved.name}" in a KVM host's settings to start copying its backups.` : `"${saved.name}" was saved.`);
    } catch (err) {
      await alert({ title: "Couldn't save target", message: errMsg(err), tone: "danger" });
    } finally {
      setBusy("");
    }
  };

  const remove = async (t) => {
    if (!(await confirm({
      title: "Remove off-site target",
      message: `Remove "${t.name}"? Backups already in the bucket stay there; Nexus Forge just stops using it.`,
      confirmLabel: "Remove",
      tone: "danger",
    }))) return;
    try {
      await deleteBackupTargetAdmin(t.id);
      await onChanged();
      info("Off-site target removed", `"${t.name}" was removed.`);
    } catch (err) {
      toastError("Remove failed", errMsg(err));
    }
  };

  return (
    <div style={{ marginTop: 28 }} data-testid="backup-targets">
      <div className="row-between" style={{ marginBottom: 10, gap: 16, alignItems: "flex-start" }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 16 }}>Off-site backup targets</h3>
          <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
            S3-compatible buckets (AWS S3, MinIO, Ceph RGW, Backblaze B2, Wasabi…). After each backup, Nexus Forge copies
            the new set to the host's target and keeps the newest sets there; restores fetch missing sets back automatically.
          </p>
        </div>
        <button type="button" className="btn btn-ghost" style={{ whiteSpace: "nowrap", flexShrink: 0 }} onClick={openNew}>Add target</button>
      </div>

      {targets.length === 0 ? (
        <p className="muted" style={{ fontSize: 13 }}>No off-site targets. Backups stay only on each host's backup directory.</p>
      ) : (
        <div className="card" style={{ overflow: "auto" }}>
          <table className="table">
            <thead>
              <tr><th>Name</th><th>Bucket</th><th>Keep</th><th>Used by</th><th>Status</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {targets.map((t) => {
                const st = rowTest[t.id] || {};
                return (
                  <tr key={t.id}>
                    <td>
                      <strong>{t.name}</strong>
                      {!t.enabled && <span className="badge badge-neutral" style={{ marginLeft: 8 }}>Disabled</span>}
                      <div className="muted mono" style={{ fontSize: 11.5 }}>{t.endpoint || "AWS S3"} · {t.region}</div>
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>{t.bucket}{t.prefix ? `/${t.prefix}` : ""}</td>
                    <td>{t.keepLast} sets</td>
                    <td style={{ fontSize: 12.5 }}>{t.usedBy?.length ? t.usedBy.join(", ") : <span className="muted">—</span>}</td>
                    <td style={{ minWidth: 160 }}>
                      {st.testing && "Testing…"}
                      {st.ok === true && <span className="badge badge-running" title={st.detail}>{st.detail}</span>}
                      {st.ok === false && <div className="login-error" style={{ maxWidth: 360, whiteSpace: "normal" }}>{st.detail}</div>}
                      {st.ok === undefined && !st.testing && "—"}
                    </td>
                    <td>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => testRow(t)}>Test</button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => openEdit(t)}>Edit</button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => remove(t)} disabled={t.usedBy?.length > 0}
                          title={t.usedBy?.length ? `Used by ${t.usedBy.join(", ")}` : undefined}>Remove</button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <div className="modal-overlay" onClick={() => setEditing(null)}>
          <div className="modal-card ch-modal" style={{ maxWidth: 640 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{editing === "new" ? "Add off-site target" : `Edit ${editing.name}`}</h3>
              <button type="button" className="ds-close" onClick={() => setEditing(null)} aria-label="Close">×</button>
            </div>
            <form className="modal-body ch-form" onSubmit={save}>
              <div className="field">
                <label>Name</label>
                <input className="control-input" value={form.name} onChange={upd("name")} required placeholder="offsite-b2" />
              </div>
              <div className="field">
                <label>Endpoint <span className="muted">(empty = AWS S3)</span></label>
                <input className="control-input mono" value={form.endpoint} onChange={upd("endpoint")} placeholder="https://s3.eu-central-003.backblazeb2.com" />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div className="field">
                  <label>Bucket</label>
                  <input className="control-input mono" value={form.bucket} onChange={upd("bucket")} required placeholder="nexus-backups" />
                </div>
                <div className="field">
                  <label>Region</label>
                  <input className="control-input mono" value={form.region} onChange={upd("region")} />
                </div>
                <div className="field">
                  <label>Access key ID</label>
                  <input className="control-input mono" value={form.accessKeyId} onChange={upd("accessKeyId")} required autoComplete="off" />
                </div>
                <div className="field">
                  <label>Secret key {editing !== "new" && editing.hasSecret && <span className="muted">(leave blank to keep)</span>}</label>
                  <input className="control-input mono" type="password" value={form.secretAccessKey} onChange={upd("secretAccessKey")}
                    required={editing === "new"} autoComplete="new-password" />
                </div>
                <div className="field">
                  <label>Path prefix <span className="muted">(optional)</span></label>
                  <input className="control-input mono" value={form.prefix} onChange={upd("prefix")} placeholder="site-a" />
                </div>
                <div className="field">
                  <label>Keep last (sets per guest)</label>
                  <input className="control-input" type="number" min="1" max="365" value={form.keepLast} onChange={upd("keepLast")} />
                </div>
              </div>
              <p className="muted" style={{ margin: "0 0 8px", fontSize: 12 }}>
                Use a key that can only list, read, write and delete in this bucket. Off-site retention is separate from the
                host's: keep more sets here for a longer history. Incremental chains are always kept whole.
              </p>
              <Toggle variant="ok" checked={form.forcePathStyle} onChange={(v) => setForm((f) => ({ ...f, forcePathStyle: v }))}
                label="Path-style URLs" description="Needed by MinIO, Ceph and most self-hosted S3 servers. Turn off for AWS virtual-hosted buckets." />
              <Toggle variant="ok" checked={form.enabled} onChange={(v) => setForm((f) => ({ ...f, enabled: v }))}
                label="Enabled" description="A disabled target keeps its settings but nothing is copied to it." />
              {testResult && (
                <div className={testResult.ok ? "set-notice" : "login-error"} style={{ marginTop: 10, whiteSpace: "normal" }}>{testResult.detail}</div>
              )}
              <div className="modal-footer" style={{ display: "flex", justifyContent: "space-between", gap: 8, marginTop: 12 }}>
                <button type="button" className="btn btn-ghost" onClick={testForm} disabled={!!busy || !form.bucket}>
                  {busy === "test" ? "Testing…" : "Test"}
                </button>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="btn btn-ghost" onClick={() => setEditing(null)}>Cancel</button>
                  <button type="submit" className="btn btn-primary" disabled={!!busy}>{busy === "save" ? "Saving…" : "Save"}</button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
