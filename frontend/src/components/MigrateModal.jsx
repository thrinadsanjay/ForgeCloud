import { useEffect, useRef, useState } from "react";
import { listKvmHostsAdmin, checkKvmMigration, startKvmMigration, getKvmMigration } from "../api/client.js";
import Toggle from "./Toggle.jsx";

const errMsg = (e) => e.response?.data?.error || e.message;

function fmtSize(b) {
  if (b == null) return "—";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  let n = Number(b);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

/** Move a KVM guest to another KVM host (admins). */
export default function MigrateModal({ resource, onClose, onChanged }) {
  const { vmid, name, status, hostId } = resource;
  const running = status === "running";
  const [hosts, setHosts] = useState(null);
  const [target, setTarget] = useState("");
  const [mode, setMode] = useState(running ? "live" : "offline");
  const [moveBackups, setMoveBackups] = useState(true);
  const [startAfter, setStartAfter] = useState(false);
  const [check, setCheck] = useState(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [job, setJob] = useState(null); // { state, startedAt } while running; then { result }
  const startedAt = useRef(null);
  const seq = useRef(0);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  useEffect(() => {
    listKvmHostsAdmin()
      .then((list) => {
        const others = list.filter((h) => h.enabled && h.id !== hostId);
        setHosts(others);
        if (others.length) setTarget(others[0].id);
      })
      .catch((e) => { setHosts([]); setError(errMsg(e)); });
  }, [hostId]);

  useEffect(() => {
    if (!target || job) return;
    const n = ++seq.current;
    setChecking(true);
    setError("");
    checkKvmMigration(vmid, target, mode)
      .then((c) => { if (n === seq.current) setCheck(c); })
      .catch((e) => { if (n === seq.current) { setCheck(null); setError(errMsg(e)); } })
      .finally(() => { if (n === seq.current) setChecking(false); });
  }, [vmid, target, mode, job]);

  // Poll while it runs. The guest's id changes when it lands on the new host,
  // so the old id keeps answering with the result.
  useEffect(() => {
    if (!job || job.result) return undefined;
    const t = setInterval(async () => {
      try {
        const s = await getKvmMigration(vmid);
        if (s.running) setJob((j) => ({ ...j, state: s.running.state, progress: s.running.progress }));
        else if (s.last && s.last.at >= startedAt.current) {
          setJob({ result: s.last });
          if (s.last.status === "ok") changed.current?.();
        }
      } catch (e) {
        setJob((j) => ({ ...j, state: `status unavailable: ${errMsg(e)}` }));
      }
    }, 2000);
    return () => clearInterval(t);
  }, [job, vmid]);

  const go = async () => {
    setError("");
    startedAt.current = new Date(Date.now() - 5000).toISOString();
    try {
      await startKvmMigration(vmid, { targetHostId: target, mode, moveBackups, ...(mode === "offline" && !running ? { start: startAfter } : {}) });
      setJob({ state: "starting" });
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const targetName = hosts?.find((h) => h.id === target)?.name || "";
  const blocked = !check || check.blockers.length > 0;
  const result = job?.result;

  return (
    <div className="modal-overlay" onClick={job && !result ? undefined : onClose}>
      <div className="modal-card ch-modal" onClick={(e) => e.stopPropagation()} data-testid="migrate-modal">
        <div className="modal-header">
          <h3>Migrate — <span className="mono">{name}</span></h3>
          <button className="ds-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="modal-body">
          {error && <div className="login-error" style={{ marginBottom: 12 }}>{error}</div>}

          {result ? (
            result.status === "ok" ? (
              <div className="set-notice" data-testid="migrate-done">
                {result.name} now runs on <strong>{result.host}</strong> (moved {result.mode === "live" ? "live" : "offline"} from {result.from}).
                {result.backups?.moved ? ` ${result.backups.moved} backup(s) moved with it.` : ""}
                {result.notes?.length ? <div style={{ marginTop: 6 }}>{result.notes.join(" ")}</div> : null}
              </div>
            ) : (
              <div className="login-error" data-testid="migrate-failed">Migration failed: {result.error} The guest stayed where it was.</div>
            )
          ) : job ? (
            <div data-testid="migrate-running">
              <p style={{ margin: "0 0 8px" }}>Moving {name} to <strong>{targetName}</strong>…</p>
              <div className="muted">{job.state}</div>
              {job.progress?.total ? (
                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>{fmtSize(job.progress.processed)} of {fmtSize(job.progress.total)}</div>
              ) : null}
              <p className="muted" style={{ fontSize: 12, marginTop: 12 }}>You can close this window; you'll get a notification when it's done.</p>
            </div>
          ) : hosts == null ? (
            <div className="empty">Loading…</div>
          ) : hosts.length === 0 ? (
            <div className="empty">There is no other enabled KVM host to move this guest to.</div>
          ) : (
            <>
              <div className="field">
                <label htmlFor="mig-target">Move to host</label>
                <select id="mig-target" className="ch-input" value={target} onChange={(e) => setTarget(e.target.value)}>
                  {hosts.map((h) => <option key={h.id} value={h.id}>{h.name} ({h.address})</option>)}
                </select>
              </div>

              <div className="field">
                <label>How</label>
              <div style={{ display: "grid", gap: 8 }} role="radiogroup">
                {running && (
                  <label className="mig-option">
                    <input type="radio" name="mig-mode" checked={mode === "live"} onChange={() => setMode("live")} />
                    <span><strong>Live</strong> — keeps running; memory and disks are copied while it works. The hosts must reach each other.</span>
                  </label>
                )}
                <label className="mig-option">
                  <input type="radio" name="mig-mode" checked={mode === "offline"} onChange={() => setMode("offline")} />
                  <span>
                    <strong>Offline</strong> — {running ? "shut down, copy the disks, start on the new host." : "copy the stopped guest's disks."} Works when the hosts can't reach each other.
                  </span>
                </label>
              </div>
              </div>

              <div className="set-row set-row-toggle" style={{ margin: "4px 0 0" }}>
                <div className="set-row-label"><label>Move its backups too</label></div>
                <Toggle variant="ok" checked={moveBackups} onChange={setMoveBackups} />
              </div>
              {mode === "offline" && !running && (
                <div className="set-row set-row-toggle" style={{ margin: "4px 0 0" }}>
                  <div className="set-row-label"><label>Start it on the new host</label></div>
                  <Toggle variant="ok" checked={startAfter} onChange={setStartAfter} />
                </div>
              )}

              <div style={{ marginTop: 16 }} data-testid="migrate-check">
                {checking && !check ? <div className="muted">Checking…</div> : check && (
                  <>
                    <div className="muted" style={{ fontSize: 13 }}>
                      {check.disks.length} disk(s): {fmtSize(check.neededBytes)} used of {fmtSize(check.totalBytes)}
                      {check.available != null ? ` · ${fmtSize(check.available)} free on ${check.to.name}` : ""}
                      {checking ? " · checking…" : ""}
                    </div>
                    {check.blockers.map((b) => <div key={b} className="login-error" style={{ marginTop: 8 }}>{b}</div>)}
                    {check.warnings.length > 0 && (
                      <ul className="muted" style={{ fontSize: 13, margin: "8px 0 0", paddingLeft: 18 }}>
                        {check.warnings.map((w) => <li key={w}>{w}</li>)}
                      </ul>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        <div className="modal-actions" style={{ justifyContent: "flex-end", marginTop: 18 }}>
          {result || job ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>Close</button>
          ) : (
            <>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>Cancel</button>
              <button type="button" className="btn btn-primary btn-sm" disabled={blocked || checking || !target} onClick={go}>
                {mode === "live" ? "Migrate live" : "Migrate"}
              </button>
            </>
          )}
        </div>
        </div>
      </div>
    </div>
  );
}
