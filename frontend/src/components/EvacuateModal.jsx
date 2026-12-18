import { useEffect, useRef, useState } from "react";
import { planKvmEvacuation, getKvmEvacuation, startKvmEvacuation, stopKvmEvacuation } from "../api/client.js";

const errMsg = (e) => e.response?.data?.error || e.message;

function fmtSize(b) {
  if (b == null) return "—";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  let n = Number(b);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

const STATUS_TONE = { moved: "badge-running", failed: "badge-stopped", moving: "badge-neutral", pending: "badge-neutral", skipped: "badge-neutral" };

/**
 * Move every guest off a KVM host in maintenance mode (admins). Running guests
 * move live, stopped ones offline, one after another, with their backups.
 */
export default function EvacuateModal({ host, onClose, onChanged }) {
  const [targetId, setTargetId] = useState("");
  const [plan, setPlan] = useState(null);
  const [planning, setPlanning] = useState(false);
  const [run, setRun] = useState(null); // evacuation record while running or after
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  // Pick up an evacuation that is already running (the modal was reopened).
  useEffect(() => {
    getKvmEvacuation(host.id).then((e) => { if (e?.state === "running") setRun(e); }).catch(() => {});
  }, [host.id]);

  useEffect(() => {
    if (run) return;
    const n = ++seq.current;
    setPlanning(true);
    setError("");
    planKvmEvacuation(host.id, targetId)
      .then((p) => { if (n === seq.current) setPlan(p); })
      .catch((e) => { if (n === seq.current) { setPlan(null); setError(errMsg(e)); } })
      .finally(() => { if (n === seq.current) setPlanning(false); });
  }, [host.id, targetId, run]);

  useEffect(() => {
    if (run?.state !== "running") return undefined;
    const t = setInterval(async () => {
      try {
        const e = await getKvmEvacuation(host.id);
        if (!e) return;
        setRun(e);
        if (e.state !== "running") changed.current?.();
      } catch (err) {
        setError(errMsg(err));
      }
    }, 2000);
    return () => clearInterval(t);
  }, [run?.state, host.id]);

  const start = async () => {
    setBusy(true);
    setError("");
    try {
      setRun(await startKvmEvacuation(host.id, targetId));
      changed.current?.();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      setRun(await stopKvmEvacuation(host.id));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const items = run ? run.items : plan?.items || [];
  const blocked = plan ? plan.items.filter((i) => i.blockers.length || !i.target).length : 0;
  const running = run?.state === "running";
  const moved = run ? run.items.filter((i) => i.status === "moved").length : 0;
  const finished = run && !running;

  return (
    <div className="modal-overlay" onClick={running ? undefined : onClose}>
      <div className="modal-card ch-modal" style={{ maxWidth: 820 }} onClick={(e) => e.stopPropagation()} data-testid="evacuate-modal">
        <div className="modal-header">
          <h3>Evacuate — <span className="mono">{host.name}</span></h3>
          <button className="ds-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="modal-body">
          {error && <div className="login-error" style={{ marginBottom: 12 }}>{error}</div>}

          {!run && (
            <>
              <p className="muted" style={{ marginTop: 0, fontSize: 13.5 }}>
                Moves every guest off this host, one at a time, together with its backups. Running guests move live and
                keep running; stopped guests are copied and stay stopped.
              </p>
              <div className="field">
                <label htmlFor="evac-target">Move guests to</label>
                <select id="evac-target" className="ch-input" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                  <option value="">Automatic: the host with the most free memory, per guest</option>
                  {(plan?.targets || []).map((t) => (
                    <option key={t.id} value={t.id}>{t.name}{t.freeMemory != null ? ` (${fmtSize(t.freeMemory)} free)` : ""}</option>
                  ))}
                </select>
              </div>
            </>
          )}

          {finished && (
            <div className={run.state === "done" && moved === run.items.length ? "set-notice" : "login-error"} style={{ marginBottom: 12 }} data-testid="evacuate-done">
              {run.state === "failed"
                ? `Evacuation failed: ${run.error}`
                : `${moved} of ${run.items.length} guest(s) moved off ${host.name}${run.state === "stopped" ? " before it was stopped" : ""}.`}
            </div>
          )}
          {running && (
            <p style={{ marginTop: 0 }} data-testid="evacuate-running">
              Moving guests off <strong>{host.name}</strong>: {moved} of {run.items.length} done. You can close this window;
              you'll get a notification when it's over.
            </p>
          )}

          {planning && !plan && !run ? (
            <div className="empty">Planning…</div>
          ) : items.length === 0 ? (
            <div className="empty">{plan ? "No guests on this host: it is empty." : ""}</div>
          ) : (
            <table className="table" data-testid="evacuate-items">
              <thead>
                <tr>
                  <th>Guest</th>
                  <th>How</th>
                  <th>To</th>
                  <th>{run ? "Status" : "Check"}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.vmid}>
                    <td>
                      <strong>{i.name}</strong>
                      {!run && <div className="muted" style={{ fontSize: 12 }}>{i.status}{i.memory ? ` · ${fmtSize(i.memory)} RAM` : ""}</div>}
                    </td>
                    <td>{i.mode === "live" ? "Live" : "Offline"}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{i.target?.name || (run ? "—" : <span className="muted">none fits</span>)}</td>
                    <td style={{ minWidth: 240, whiteSpace: "normal" }}>
                      {run ? (
                        <>
                          <span className={`badge ${STATUS_TONE[i.status] || "badge-neutral"}`}>{i.status}</span>
                          {i.status === "moving" && (
                            <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                              {i.state}
                              {i.progress?.total ? ` · ${fmtSize(i.progress.processed)} of ${fmtSize(i.progress.total)}` : ""}
                            </div>
                          )}
                          {i.error && <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>{i.error}</div>}
                          {i.notes?.length ? <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>{i.notes.join(" ")}</div> : null}
                        </>
                      ) : (
                        <>
                          {i.blockers.length === 0 && i.target && <span className="badge badge-running">Ready</span>}
                          {i.blockers.map((b) => <div key={b} className="login-error" style={{ marginTop: 4 }}>{b}</div>)}
                          {i.warnings.length > 0 && (
                            <ul className="muted" style={{ fontSize: 12, margin: "4px 0 0", paddingLeft: 16 }}>
                              {i.warnings.map((w) => <li key={w}>{w}</li>)}
                            </ul>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {!run && blocked > 0 && (
            <p className="muted" style={{ fontSize: 12.5 }}>
              {blocked} guest(s) can't move as things stand. The others still move; fix the rest and evacuate again.
            </p>
          )}

          <div className="modal-actions" style={{ justifyContent: "flex-end", marginTop: 18 }}>
            {running ? (
              <>
                <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>Close</button>
                <button type="button" className="btn btn-danger btn-sm" disabled={busy || run.stopRequested} onClick={stop}>
                  {run.stopRequested ? "Stopping after this guest…" : "Stop"}
                </button>
              </>
            ) : finished ? (
              <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>Close</button>
            ) : (
              <>
                <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>Cancel</button>
                <button type="button" className="btn btn-primary btn-sm" disabled={busy || planning || !plan || items.length === 0 || blocked === items.length} onClick={start}>
                  Evacuate {items.length ? `${items.length} guest(s)` : ""}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
