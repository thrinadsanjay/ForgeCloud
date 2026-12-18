import { getKvmHost, placeableKvmHosts } from "../providers/kvm/kvmHostStore.js";
import { listHostGuests, hostStats } from "../providers/kvm/kvmDriver.js";
import { checkMigration, startKvmMigration, migrationStatus } from "./kvmMigrationService.js";
import { notifyAdmins } from "./notificationStore.js";
import { logAudit } from "./auditService.js";

// Host maintenance: move every guest off a KVM host, one at a time. Running
// guests move live, stopped ones offline. The target is the host the admin
// picked, or ("auto") the placeable host with the most free memory that can
// take the guest; free memory is re-read before every guest.

const evacuations = new Map(); // hostId -> { state, startedAt, finishedAt, items, stopRequested, actor }

function fail(message, status = 409) {
  return Object.assign(new Error(message), { status });
}

/** Free memory per candidate host, minus what this plan already sends there. */
async function freeMemory(candidates) {
  const out = new Map();
  await Promise.all(candidates.map(async (h) => {
    const s = await hostStats(h).catch(() => null);
    if (s?.memory?.total) out.set(h.id, s.memory.total - (s.memory.used || 0));
  }));
  return out;
}

/** Pick the target for one guest: the given host, or the one with the most room. */
function pickTarget(guest, candidates, free, targetHostId) {
  if (targetHostId) return candidates.find((h) => h.id === targetHostId) || null;
  // A stopped guest needs no memory now, but it should fit when started.
  const need = guest.maxmem || 0;
  const ranked = candidates
    .filter((h) => free.has(h.id) && free.get(h.id) >= need)
    .sort((a, b) => free.get(b.id) - free.get(a.id));
  return ranked[0] || null;
}

function candidatesFor(host, targetHostId) {
  const all = placeableKvmHosts().filter((h) => h.id !== host.id);
  if (targetHostId) {
    const t = getKvmHost(targetHostId);
    if (!t) throw fail("Target KVM host not found", 404);
    if (t.id === host.id) throw fail("Pick another host than the one being evacuated", 400);
    if (!all.includes(t)) throw fail(`KVM host "${t.name}" is disabled or in maintenance mode`);
  }
  return all;
}

function hostOrThrow(hostId) {
  const host = getKvmHost(String(hostId || ""));
  if (!host) throw fail("KVM host not found", 404);
  return host;
}

/**
 * What an evacuation would do now: each guest with its mode, its target and
 * whatever blocks it. Changes nothing.
 */
export async function planEvacuation(hostId, { targetHostId = "" } = {}) {
  const host = hostOrThrow(hostId);
  const candidates = candidatesFor(host, targetHostId);
  const guests = (await listHostGuests(host)).filter((g) => !g.template);
  const free = await freeMemory(candidates);
  const items = [];
  for (const g of guests) {
    const mode = g.status === "running" ? "live" : "offline";
    const target = pickTarget(g, candidates, free, targetHostId);
    const item = { vmid: g.vmid, name: g.name, status: g.status, mode, memory: g.maxmem, target: target ? { id: target.id, name: target.name } : null, blockers: [], warnings: [] };
    if (!target) {
      item.blockers.push(candidates.length ? "No other host has enough free memory for it." : "There is no other enabled KVM host outside maintenance.");
    } else {
      const c = await checkMigration({ vmid: g.vmid, targetHostId: target.id, mode }).catch((e) => ({ blockers: [e.message], warnings: [] }));
      item.blockers.push(...c.blockers);
      item.warnings.push(...c.warnings);
      if (!targetHostId && free.has(target.id)) free.set(target.id, free.get(target.id) - (g.maxmem || 0));
    }
    items.push(item);
  }
  return {
    host: { id: host.id, name: host.name, maintenance: !!host.maintenance },
    targets: candidates.map((h) => ({ id: h.id, name: h.name, freeMemory: free.get(h.id) ?? null })),
    items,
  };
}

/** The running or last evacuation of a host. */
export function evacuationStatus(hostId) {
  const e = evacuations.get(String(hostId));
  if (!e) return null;
  const { actor: _actor, ...rest } = e;
  const items = rest.items.map((i) => ({ ...i }));
  if (rest.current) {
    const live = migrationStatus(rest.current)?.running;
    const item = items.find((i) => i.vmid === rest.current);
    if (live && item) Object.assign(item, { state: live.state, progress: live.progress || null });
  }
  return { ...rest, items };
}

async function moveOne(host, item, { targetHostId, actor }) {
  // Plan this guest again just before moving it: state and free memory change.
  const candidates = candidatesFor(host, targetHostId);
  const guest = (await listHostGuests(host)).find((g) => g.vmid === item.vmid);
  if (!guest) {
    Object.assign(item, { status: "skipped", error: "No longer on this host." });
    return;
  }
  const free = targetHostId ? new Map() : await freeMemory(candidates);
  const target = pickTarget(guest, candidates, free, targetHostId);
  if (!target) {
    Object.assign(item, { status: "failed", error: "No other host has enough free memory for it." });
    return;
  }
  item.mode = guest.status === "running" ? "live" : "offline";
  item.target = { id: target.id, name: target.name };
  item.status = "moving";
  try {
    // Offline moves keep the guest's power state: stopped guests stay stopped.
    const { done } = await startKvmMigration(item.vmid, { targetHostId: target.id, mode: item.mode, moveBackups: true, quiet: true }, actor);
    item.state = "migrating";
    const rec = await done;
    if (rec.status === "ok") Object.assign(item, { status: "moved", newVmid: rec.vmid, notes: rec.notes || [], error: "" });
    else Object.assign(item, { status: "failed", error: rec.error });
  } catch (err) {
    Object.assign(item, { status: "failed", error: err.message });
  }
}

/**
 * Start evacuating a host in maintenance mode. Resolves at once with the
 * evacuation record; the guests move one after another in the background.
 */
export async function startEvacuation(hostId, { targetHostId = "" } = {}, actor) {
  const host = hostOrThrow(hostId);
  if (!host.maintenance) throw fail("Put the host in maintenance mode first, so no new guests land on it while it empties.");
  const cur = evacuations.get(host.id);
  if (cur?.state === "running") throw fail("This host is already being evacuated.");
  candidatesFor(host, targetHostId);
  const guests = (await listHostGuests(host)).filter((g) => !g.template);
  const e = {
    state: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    targetHostId: targetHostId || "auto",
    stopRequested: false,
    items: guests.map((g) => ({ vmid: g.vmid, name: g.name, status: "pending", mode: g.status === "running" ? "live" : "offline", target: null, error: "" })),
    actor,
  };
  evacuations.set(host.id, e);
  logAudit({ actor, action: "kvm.host.evacuate", target: host.name, status: "success", detail: { guests: e.items.length, target: e.targetHostId } });
  (async () => {
    for (const item of e.items) {
      if (e.stopRequested) {
        item.status = "skipped";
        item.error = "Evacuation stopped.";
        continue;
      }
      e.current = item.vmid;
      await moveOne(host, item, { targetHostId, actor });
    }
    e.current = null;
    e.state = e.stopRequested ? "stopped" : "done";
    e.finishedAt = new Date().toISOString();
    const moved = e.items.filter((i) => i.status === "moved").length;
    const failed = e.items.filter((i) => i.status === "failed");
    if (!e.items.length) return;
    logAudit({ actor, action: "kvm.host.evacuate.done", target: host.name, status: failed.length ? "failure" : "success", detail: { moved, failed: failed.map((i) => ({ name: i.name, error: i.error })) } });
    notifyAdmins({
      type: failed.length ? "warning" : "success",
      title: `${host.name}: ${moved} of ${e.items.length} guest(s) moved off`,
      message: failed.length
        ? `Evacuation of ${host.name} ${e.state === "stopped" ? "was stopped" : "finished"}. Not moved: ${failed.map((i) => `${i.name} (${i.error})`).join("; ")}`
        : `Evacuation of ${host.name} ${e.state === "stopped" ? "was stopped" : "finished"}: every guest was moved.`,
      link: "/admin",
      meta: { category: "operations" },
    });
  })().catch((err) => {
    e.state = "failed";
    e.error = err.message;
    e.finishedAt = new Date().toISOString();
  });
  return evacuationStatus(host.id);
}

/** Stop after the guest that is moving now. */
export function stopEvacuation(hostId) {
  const e = evacuations.get(String(hostId));
  if (!e || e.state !== "running") throw fail("No evacuation is running on this host.");
  e.stopRequested = true;
  return evacuationStatus(hostId);
}

export const _test = { pickTarget };
