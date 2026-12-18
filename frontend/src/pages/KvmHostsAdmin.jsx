import { useEffect, useState } from "react";
import {
  listKvmHostsAdmin,
  createKvmHostAdmin,
  updateKvmHostAdmin,
  deleteKvmHostAdmin,
  testKvmHostAdmin,
  forgetKvmHostKeyAdmin,
  checkKvmHostAdmin,
  getKvmHostOverviewAdmin,
  listKvmTemplatesAdmin,
  setKvmTemplateAdmin,
  listBackupTargetsAdmin,
} from "../api/client.js";
import BackupTargetsSection from "./BackupTargetsSection.jsx";
import { useDialog } from "../components/DialogProvider.jsx";
import { useToast } from "../components/ToastProvider.jsx";
import EmptyState from "../components/EmptyState.jsx";
import Toggle from "../components/Toggle.jsx";
import TextFileInput from "../components/TextFileInput.jsx";
import EvacuateModal from "../components/EvacuateModal.jsx";

// Admin → Infrastructure → KVM hosts. Plain KVM/QEMU machines managed with
// libvirt over SSH (no agent). Each host gets a pinned SSH host key, a
// pre-flight check, and a list of base images to offer as VM templates.

const emptyForm = () => ({
  name: "",
  address: "",
  port: "22",
  sshUser: "root",
  sshPrivateKey: "",
  libvirtUri: "qemu:///system",
  storagePool: "default",
  templatePool: "default",
  network: "default",
  backupDir: "",
  offsiteTargetId: "",
  enabled: true,
  maintenance: false,
});

const errMsg = (e) => e.response?.data?.error || e.message;
const GiB = 1024 ** 3;
const fmtGiB = (b) => (b ? `${Math.round(b / GiB)} GiB` : "—");

function CheckList({ checks }) {
  if (!checks) return null;
  const tone = { ok: "badge-running", warn: "badge-neutral", fail: "badge-stopped" };
  return (
    <ul className="kvm-checklist">
      {checks.map((c) => (
        <li key={c.id}>
          <span className={`badge ${tone[c.status] || "badge-neutral"}`}>{c.status}</span>
          <strong>{c.id}</strong>
          <span className="muted">{c.detail}</span>
        </li>
      ))}
    </ul>
  );
}

function TemplatesPanel({ host, onClose }) {
  const { success, error: toastError } = useToast();
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState("");

  useEffect(() => {
    listKvmTemplatesAdmin(host.id)
      .then((vols) => setRows(vols.map((v) => ({
        ...v,
        osName: v.meta?.osName || "",
        credUser: v.meta?.credUser || "root",
        packageManager: v.meta?.packageManager || "apt",
      }))))
      .catch((e) => setError(errMsg(e)));
  }, [host.id]);

  const upd = (name, k) => (e) => setRows((rs) => rs.map((r) => (r.name === name ? { ...r, [k]: e.target.value } : r)));

  const save = async (r) => {
    setSaving(r.name);
    try {
      await setKvmTemplateAdmin(host.id, r.name, { osName: r.osName, credUser: r.credUser, packageManager: r.packageManager });
      success(r.osName ? "Template saved" : "Template hidden", r.osName ? `${r.osName} is now offered on Provision.` : `${r.name} is no longer offered.`);
    } catch (e) {
      toastError("Couldn't save template", errMsg(e));
    } finally {
      setSaving("");
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card ch-modal" style={{ maxWidth: 880 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Templates on {host.name}</h3>
          <button type="button" className="ds-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="modal-body">
          <p className="muted" style={{ marginTop: 0 }}>
            Base images (qcow2/img) in pool <span className="mono">{host.templatePool}</span>. Give an image an OS name to
            offer it on the Provision page; clear the name to hide it. Use cloud images with cloud-init
            (Ubuntu, Debian, Rocky, Alma…): Nexus Forge clones them copy-on-write and attaches a cloud-init seed.
          </p>
          {error && <div className="login-error">{error}</div>}
          {!rows && !error && <p className="muted">Loading volumes…</p>}
          {rows && rows.length === 0 && (
            <p className="muted">
              No images in this pool yet. On the host, for example:<br />
              <span className="mono">virsh vol-create-as {host.templatePool} … </span> or download a cloud image into the pool's directory and run
              <span className="mono"> virsh pool-refresh {host.templatePool}</span>.
            </p>
          )}
          {rows && rows.length > 0 && (
            <table className="table table-dense">
              <thead>
                <tr><th>Volume</th><th>OS name (shown to users)</th><th>Login user</th><th>Packages</th><th /></tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.name}>
                    <td className="mono" style={{ fontSize: 12 }}>{r.name}<div className="muted">{r.capacity}</div></td>
                    <td><input className="control-input" value={r.osName} onChange={upd(r.name, "osName")} placeholder="Ubuntu 24.04 (KVM)" /></td>
                    <td><input className="control-input mono" style={{ width: 110 }} value={r.credUser} onChange={upd(r.name, "credUser")} /></td>
                    <td>
                      <select className="control-select" value={r.packageManager} onChange={upd(r.name, "packageManager")}>
                        {["apt", "dnf", "yum", "zypper", "apk"].map((pm) => <option key={pm} value={pm}>{pm}</option>)}
                      </select>
                    </td>
                    <td>
                      <button type="button" className="btn btn-ghost btn-sm" disabled={saving === r.name} onClick={() => save(r)}>
                        {saving === r.name ? "Saving…" : "Save"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

export default function KvmHostsAdmin({ embedded = false }) {
  const { confirm, alert } = useDialog();
  const { success, error: toastError, info } = useToast();
  const [hosts, setHosts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(null); // null | 'new' | host
  const [form, setForm] = useState(emptyForm());
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState({}); // id -> { checking, ok, detail, checks, overview }
  const [templatesFor, setTemplatesFor] = useState(null);
  const [targets, setTargets] = useState([]);
  const [evacuating, setEvacuating] = useState(null);

  const loadTargets = () => listBackupTargetsAdmin().then(setTargets).catch(() => setTargets([]));

  const load = async () => {
    setLoading(true);
    loadTargets();
    try {
      setHosts(await listKvmHostsAdmin());
      setError("");
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const setHostStatus = (id, patch) => setStatus((s) => ({ ...s, [id]: { ...(s[id] || {}), ...patch } }));

  const openNew = () => { setForm(emptyForm()); setEditing("new"); };
  const openEdit = (h) => {
    setForm({
      name: h.name,
      address: h.address,
      port: String(h.port || 22),
      sshUser: h.sshUser || "root",
      sshPrivateKey: "",
      libvirtUri: h.libvirtUri || "qemu:///system",
      storagePool: h.storagePool || "default",
      templatePool: h.templatePool || "default",
      network: h.network || "default",
      backupDir: h.backupDir || "",
      offsiteTargetId: h.offsiteTargetId || "",
      enabled: h.enabled !== false,
      maintenance: h.maintenance === true,
    });
    setEditing(h);
  };

  const upd = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  // Test, asking the admin to trust the host key the first time.
  const test = async (h) => {
    setHostStatus(h.id, { checking: true, ok: undefined, detail: "" });
    try {
      let r = await testKvmHostAdmin(h.id);
      if (r.needsTrust) {
        const ok = await confirm({
          title: `Trust ${h.name}?`,
          message: `First connection to ${h.address}. The host presented this SSH key fingerprint:\n\n${r.fingerprint}\n\nCompare it with the output of "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub" on the host. Nexus Forge refuses to connect if it ever changes.`,
          confirmLabel: "Trust and connect",
        });
        if (!ok) { setHostStatus(h.id, { checking: false, ok: false, detail: "Host key not trusted" }); return; }
        r = await testKvmHostAdmin(h.id, r.fingerprint);
      }
      if (!r.ok) throw new Error(r.error || "Connection failed");
      setHostStatus(h.id, { checking: false, ok: true, detail: `${r.hostname} · libvirt ${r.libvirt || "?"}` });
      success("Connection OK", `${h.name} · ${r.hostname} · libvirt ${r.libvirt || "?"}`);
      load();
      getKvmHostOverviewAdmin(h.id).then((o) => setHostStatus(h.id, { overview: o })).catch(() => {});
    } catch (e) {
      setHostStatus(h.id, { checking: false, ok: false, detail: errMsg(e) });
      toastError("Connection failed", errMsg(e));
    }
  };

  const check = async (h) => {
    setHostStatus(h.id, { checksLoading: true });
    try {
      const { checks } = await checkKvmHostAdmin(h.id);
      setHostStatus(h.id, { checksLoading: false, checks });
    } catch (e) {
      setHostStatus(h.id, { checksLoading: false, checks: [{ id: "connection", status: "fail", detail: errMsg(e) }] });
    }
  };

  const forgetKey = async (h) => {
    if (!(await confirm({ title: "Forget host key", message: `Forget the pinned SSH key of "${h.name}"? Only do this if the host was reinstalled. The next test asks you to trust its new key.`, confirmLabel: "Forget key", tone: "danger" }))) return;
    try {
      await forgetKvmHostKeyAdmin(h.id);
      await load();
      info("Host key forgotten", "Run Test to trust the new key.");
    } catch (e) {
      toastError("Couldn't forget key", errMsg(e));
    }
  };

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    const wasNew = editing === "new";
    try {
      const payload = { ...form, port: Number(form.port) || 22 };
      if (!payload.sshPrivateKey.trim()) delete payload.sshPrivateKey;
      const saved = wasNew ? await createKvmHostAdmin(payload) : await updateKvmHostAdmin(editing.id, payload);
      setEditing(null);
      await load();
      success(wasNew ? "KVM host added" : "KVM host updated", `"${saved.name}" was saved. Run Test to trust its host key.`);
      if (wasNew) test(saved);
    } catch (err) {
      await alert({ title: "Couldn't save host", message: errMsg(err), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  // Maintenance mode: the host takes no new guests, restores or migrations.
  // Guests already on it keep running until they are evacuated.
  const setMaintenance = async (h, on) => {
    if (on && !(await confirm({
      title: `Maintenance mode for ${h.name}`,
      message: `${h.name} stops taking new guests, restores and migrations. Its guests keep running until you evacuate them to other hosts.`,
      confirmLabel: "Enter maintenance",
    }))) return;
    try {
      await updateKvmHostAdmin(h.id, { maintenance: on });
      await load();
      if (on) info("Maintenance mode on", `Evacuate ${h.name} to move its guests to other hosts.`);
      else success("Maintenance mode off", `${h.name} takes new guests again.`);
    } catch (err) {
      toastError("Couldn't change maintenance mode", errMsg(err));
    }
  };

  const remove = async (h) => {
    if (!(await confirm({ title: "Remove KVM host", message: `Remove "${h.name}" from Nexus Forge? Its VMs keep running on the host but disappear from the portal.`, confirmLabel: "Remove", tone: "danger" }))) return;
    try {
      await deleteKvmHostAdmin(h.id);
      await load();
      info("KVM host removed", `"${h.name}" was removed.`);
    } catch (err) {
      toastError("Remove failed", errMsg(err));
    }
  };

  return (
    <div className={embedded ? "adm-board" : "page adm-board"}>
      <div className="page-head" style={{ marginBottom: 16 }}>
        <h2 style={{ margin: 0, fontSize: 18 }}>KVM hosts</h2>
        <p className="muted" style={{ margin: "6px 0 0" }}>
          Plain KVM/QEMU machines managed with libvirt over SSH: no agent to install. The host needs libvirt, qemu-img and
          a storage pool; the SSH user must be root or in the libvirt group.
        </p>
      </div>

      <div className="row-between" style={{ marginBottom: 14 }}>
        <span className="muted" style={{ fontSize: 13 }}>{hosts.length} host{hosts.length === 1 ? "" : "s"}</span>
        <button type="button" className="btn btn-primary" onClick={openNew}>Add KVM host</button>
      </div>

      {error && <div className="login-error" style={{ marginBottom: 12 }}>{error}</div>}

      {loading ? (
        <p className="muted">Loading…</p>
      ) : hosts.length === 0 && !editing ? (
        <EmptyState
          icon="🖥"
          title="No KVM hosts yet"
          description="Add a Linux machine running libvirt/KVM. Nexus Forge connects over SSH with a key you provide."
          actionLabel="Add KVM host"
          onAction={openNew}
        />
      ) : (
        <div className="card" style={{ overflow: "auto" }}>
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>SSH</th>
                <th>Storage · network</th>
                <th>Host key</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {hosts.map((h) => {
                const st = status[h.id] || {};
                return (
                  <tr key={h.id}>
                    <td>
                      <strong>{h.name}</strong>
                      {!h.enabled && <span className="badge badge-neutral" style={{ marginLeft: 8 }}>Disabled</span>}
                      {h.maintenance && <span className="badge badge-warn" style={{ marginLeft: 8 }} data-testid="maintenance-badge">Maintenance</span>}
                      {h.evacuation === "running" && <span className="badge badge-neutral" style={{ marginLeft: 8 }}>Evacuating…</span>}
                      <div className="muted mono" style={{ fontSize: 11.5 }}>{h.libvirtUri}</div>
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>{h.sshUser}@{h.address}:{h.port}</td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {h.storagePool} · {h.network}
                      {h.templatePool !== h.storagePool && <div className="muted">templates: {h.templatePool}</div>}
                      <div className="muted">backups: {h.backupDir || "off"}</div>
                      {h.backupDir && h.offsiteTargetId && (
                        <div className="muted">off-site: {targets.find((t) => t.id === h.offsiteTargetId)?.name || "?"}</div>
                      )}
                    </td>
                    <td>
                      {h.hostKeySha256
                        ? <span className="badge badge-running" title={h.hostKeySha256}>Pinned</span>
                        : <span className="badge badge-neutral">Not trusted yet</span>}
                    </td>
                    <td style={{ minWidth: 220 }}>
                      {st.checking && "Checking…"}
                      {st.ok === true && <span className="badge badge-running">Healthy</span>}
                      {st.ok === true && <div className="muted" style={{ fontSize: 12 }}>{st.detail}</div>}
                      {st.ok === false && (
                        <>
                          <span className="badge badge-stopped">Unreachable</span>
                          <div className="login-error" style={{ marginTop: 6, maxWidth: 420, whiteSpace: "normal" }}>{st.detail}</div>
                        </>
                      )}
                      {st.overview && (
                        <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                          {st.overview.stats.cpus} CPU · {fmtGiB(st.overview.stats.memory.total)} RAM ·
                          pool {fmtGiB(st.overview.stats.storage.avail)} free · {st.overview.running}/{st.overview.guests} VMs running
                        </div>
                      )}
                      {st.ok === undefined && !st.checking && "—"}
                      {st.checksLoading && <div className="muted">Running checks…</div>}
                      <CheckList checks={st.checks} />
                    </td>
                    <td>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => test(h)}>Test</button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => check(h)} disabled={!h.hostKeySha256}>Check host</button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTemplatesFor(h)} disabled={!h.hostKeySha256}>Templates</button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => openEdit(h)}>Edit</button>
                        {h.maintenance ? (
                          <>
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEvacuating(h)} disabled={!h.hostKeySha256}>Evacuate…</button>
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMaintenance(h, false)} disabled={h.evacuation === "running"}>End maintenance</button>
                          </>
                        ) : (
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMaintenance(h, true)}>Maintenance</button>
                        )}
                        {h.hostKeySha256 && <button type="button" className="btn btn-ghost btn-sm" onClick={() => forgetKey(h)}>Forget key</button>}
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => remove(h)}>Remove</button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!loading && <BackupTargetsSection targets={targets} onChanged={load} />}

      {evacuating && <EvacuateModal host={evacuating} onClose={() => { setEvacuating(null); load(); }} onChanged={load} />}

      {templatesFor && <TemplatesPanel host={templatesFor} onClose={() => { setTemplatesFor(null); load(); }} />}

      {editing && (
        <div className="modal-overlay" onClick={() => setEditing(null)}>
          <div className="modal-card ch-modal" style={{ maxWidth: 640 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{editing === "new" ? "Add KVM host" : `Edit ${editing.name}`}</h3>
              <button type="button" className="ds-close" onClick={() => setEditing(null)} aria-label="Close">×</button>
            </div>
            <form className="modal-body ch-form" onSubmit={save}>
              <div className="field">
                <label>Name</label>
                <input className="control-input" value={form.name} onChange={upd("name")} required placeholder="kvm01" />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 100px 140px", gap: 10 }}>
                <div className="field">
                  <label>Address</label>
                  <input className="control-input mono" value={form.address} onChange={upd("address")} required placeholder="10.0.0.21" />
                </div>
                <div className="field">
                  <label>SSH port</label>
                  <input className="control-input mono" value={form.port} onChange={upd("port")} inputMode="numeric" />
                </div>
                <div className="field">
                  <label>SSH user</label>
                  <input className="control-input mono" value={form.sshUser} onChange={upd("sshUser")} />
                </div>
              </div>
              <div className="field">
                <label>SSH private key {editing !== "new" && <span className="muted">(leave blank to keep)</span>}</label>
                <textarea
                  className="control-input mono"
                  rows={4}
                  value={form.sshPrivateKey}
                  onChange={upd("sshPrivateKey")}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  required={editing === "new"}
                />
                <TextFileInput accept=".pem,.key,text/plain,*" label="Upload key" onLoad={(text) => setForm((f) => ({ ...f, sshPrivateKey: text }))} disabled={busy} />
                <p className="muted" style={{ margin: "4px 0 0", fontSize: 12 }}>
                  Use a dedicated key (ssh-keygen -t ed25519) and add its public half to the user's authorized_keys on the host.
                </p>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div className="field">
                  <label>Storage pool (new disks)</label>
                  <input className="control-input mono" value={form.storagePool} onChange={upd("storagePool")} />
                </div>
                <div className="field">
                  <label>Template pool (base images)</label>
                  <input className="control-input mono" value={form.templatePool} onChange={upd("templatePool")} />
                </div>
                <div className="field">
                  <label>Network</label>
                  <input className="control-input mono" value={form.network} onChange={upd("network")} placeholder="default or bridge:br0" />
                </div>
                <div className="field">
                  <label>libvirt URI</label>
                  <input className="control-input mono" value={form.libvirtUri} onChange={upd("libvirtUri")} />
                </div>
              </div>
              <div className="field">
                <label>Backup directory</label>
                <input className="control-input mono" value={form.backupDir} onChange={upd("backupDir")} placeholder="/var/lib/libvirt/backups (empty = backups off)" />
                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  Absolute path on the host where full guest backups are written. Keep it under /var/lib/libvirt so
                  AppArmor/SELinux let QEMU write there, or label it for libvirt. Leave empty to turn backups off.
                </div>
              </div>
              <div className="field">
                <label>Off-site copies to</label>
                <select className="control-select" value={form.offsiteTargetId} onChange={upd("offsiteTargetId")} disabled={!form.backupDir.trim()}>
                  <option value="">None (keep backups on this host only)</option>
                  {targets.map((t) => (
                    <option key={t.id} value={t.id}>{t.name} · {t.bucket}{t.enabled ? "" : " (disabled)"}</option>
                  ))}
                </select>
                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  {targets.length
                    ? "Each new backup is also copied to this bucket, so you can restore after losing the host."
                    : "Add an off-site target below to copy backups to an S3-compatible bucket."}
                </div>
              </div>
              <Toggle variant="ok" checked={form.enabled} onChange={(v) => setForm((f) => ({ ...f, enabled: v }))} label="Enabled" description="Disabled hosts and their templates are hidden from users." />
              {editing !== "new" && (
                <Toggle checked={form.maintenance} onChange={(v) => setForm((f) => ({ ...f, maintenance: v }))} label="Maintenance mode" description="No new guests, restores or migrations onto this host. Its guests keep running until you evacuate them." />
              )}
              <div className="modal-footer" style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 }}>
                <button type="button" className="btn btn-ghost" onClick={() => setEditing(null)}>Cancel</button>
                <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
