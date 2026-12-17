import { createPathWebSocketServer } from "./wsRouter.js";
import { takeConsoleTicket } from "../providers/consoleTickets.js";
import { pve, kvm, resourceLabel } from "../providers/index.js";
import { forwardLocal } from "../providers/kvm/sshExec.js";
import { logAudit } from "../services/auditService.js";

// /ws/console?ticket=...: a binary relay between noVNC in the browser and the
// guest's VNC server. KVM: SSH port-forward to the display on the host
// (graphics listen on 127.0.0.1 only). Proxmox: server-side vncwebsocket.

function closeWith(ws, code, reason) {
  try { ws.close(code, String(reason || "").slice(0, 120)); } catch (_) { /* gone */ }
}

export function attachConsoleWs(httpServer) {
  const wss = createPathWebSocketServer(httpServer, "/ws/console");

  wss.on("connection", async (ws, req) => {
    const url = new URL(req.url, "http://localhost");
    const ticket = takeConsoleTicket(url.searchParams.get("ticket"));
    if (!ticket) return closeWith(ws, 4401, "Console ticket is invalid or expired");

    // Hold client bytes until the upstream is open.
    const early = [];
    const bufferEarly = (data) => early.push(data);
    ws.on("message", bufferEarly);

    const audit = (status, detail) => logAudit({
      actor: ticket.actor,
      action: "vm.console",
      target: resourceLabel(ticket.vmid),
      status,
      detail,
    });

    try {
      if (ticket.provider === "kvm") {
        const { host, port } = await kvm.vncPort({ vmid: ticket.vmid });
        const stream = await forwardLocal(host, port);
        ws.off("message", bufferEarly);
        for (const d of early) stream.write(d);
        ws.on("message", (d) => stream.write(d));
        stream.on("data", (d) => { if (ws.readyState === 1) ws.send(d, { binary: true }); });
        stream.on("close", () => closeWith(ws, 1000, "Console closed"));
        stream.on("error", (e) => closeWith(ws, 1011, e.message));
        ws.on("close", () => { try { stream.end(); } catch (_) { /* gone */ } });
      } else {
        const up = await pve.openVncWebSocket(ticket.pve);
        await new Promise((resolve, reject) => {
          up.once("open", resolve);
          up.once("error", reject);
          up.once("unexpected-response", (_r, res) => reject(new Error(`Proxmox refused the console (HTTP ${res.statusCode})`)));
        });
        ws.off("message", bufferEarly);
        for (const d of early) up.send(d, { binary: true });
        ws.on("message", (d) => { if (up.readyState === 1) up.send(d, { binary: true }); });
        up.on("message", (d) => { if (ws.readyState === 1) ws.send(d, { binary: true }); });
        up.on("close", () => closeWith(ws, 1000, "Console closed"));
        up.on("error", (e) => closeWith(ws, 1011, e.message));
        ws.on("close", () => { try { up.close(); } catch (_) { /* gone */ } });
      }
      audit("success", { provider: ticket.provider });
    } catch (err) {
      audit("failure", { provider: ticket.provider, error: err.message });
      closeWith(ws, 1011, err.message);
    }
  });
}
