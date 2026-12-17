import { useEffect, useRef, useState } from "react";
import { openResourceConsole } from "../api/client.js";

// Graphical console (noVNC) for a VM on Proxmox or a KVM host. The API hands
// out a one-time ticket; the browser then opens /ws/console with it, and the
// backend relays VNC to the guest. noVNC is loaded on demand.

function wsUrl(path) {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${path}`;
}

export default function ConsoleModal({ resource, onClose }) {
  const screenRef = useRef(null);
  const rfbRef = useRef(null);
  const [state, setState] = useState({ phase: "connecting", message: "Opening console…" });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [{ default: RFB }, session] = await Promise.all([
          import("@novnc/novnc"),
          openResourceConsole(resource.type || "vm", resource.vmid),
        ]);
        if (cancelled || !screenRef.current) return;
        const rfb = new RFB(screenRef.current, wsUrl(session.path), {
          credentials: session.password ? { password: session.password } : undefined,
        });
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.background = "#0d1320";
        rfb.addEventListener("connect", () => setState({ phase: "connected", message: "" }));
        rfb.addEventListener("disconnect", (e) => setState({
          phase: "closed",
          message: e.detail?.clean ? "Console closed." : "The console connection was lost.",
        }));
        rfb.addEventListener("securityfailure", (e) => setState({
          phase: "closed",
          message: `Console authentication failed${e.detail?.reason ? `: ${e.detail.reason}` : ""}.`,
        }));
        rfb.addEventListener("credentialsrequired", () => {
          if (session.password) rfb.sendCredentials({ password: session.password });
        });
        rfbRef.current = rfb;
      } catch (err) {
        if (!cancelled) setState({ phase: "closed", message: err.response?.data?.error || err.message });
      }
    })();
    return () => {
      cancelled = true;
      try { rfbRef.current?.disconnect(); } catch (_) { /* already closed */ }
      rfbRef.current = null;
    };
  }, [resource.type, resource.vmid]);

  const sendCad = () => rfbRef.current?.sendCtrlAltDel();
  const label = resource.name || String(resource.vmid);

  return (
    <div className="terminal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="terminal-modal console-modal" role="dialog" aria-label={`Console of ${label}`}>
        <div className="terminal-modal-header">
          <span>
            <span className={`terminal-dot ${state.phase === "connected" ? "green" : state.phase === "closed" ? "red" : "yellow"}`} />
            &nbsp;&nbsp;{label} — console{resource.provider === "kvm" ? " (KVM)" : ""}
          </span>
          <span className="terminal-header-actions">
            <button
              type="button"
              className="console-cad-btn"
              onClick={sendCad}
              disabled={state.phase !== "connected"}
              title="Send Ctrl+Alt+Del"
            >Ctrl+Alt+Del</button>
            <button type="button" className="close-btn" onClick={onClose} title="Close console" aria-label="Close console">×</button>
          </span>
        </div>
        <div className="console-screen" ref={screenRef}>
          {state.phase !== "connected" && (
            <div className="console-status">{state.message}</div>
          )}
        </div>
      </div>
    </div>
  );
}
