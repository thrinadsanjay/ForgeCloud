import crypto from "crypto";

// One-time console tickets. noVNC speaks raw RFB from the first byte, so the
// WebSocket cannot carry a login message: the browser first asks the API (with
// its normal session) for a ticket, then opens /ws/console?ticket=... within
// TICKET_TTL_MS. A ticket works once.

const TICKET_TTL_MS = 30_000;
const tickets = new Map();

function sweep() {
  const now = Date.now();
  for (const [k, t] of tickets) if (t.expiresAt <= now) tickets.delete(k);
}

export function issueConsoleTicket(data) {
  sweep();
  const id = crypto.randomBytes(24).toString("base64url");
  tickets.set(id, { ...data, expiresAt: Date.now() + TICKET_TTL_MS });
  return id;
}

export function takeConsoleTicket(id) {
  sweep();
  const t = tickets.get(String(id || ""));
  if (!t) return null;
  tickets.delete(String(id));
  return t.expiresAt > Date.now() ? t : null;
}
