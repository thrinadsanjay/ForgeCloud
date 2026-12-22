import { migrateGuest, checkMigration } from "../providers/kvm/kvmMigrate.js";
import { activity } from "../providers/kvm/kvmBackup.js";
import { resourceLabel } from "../providers/refs.js";
import { renameOwner, getOwner } from "./ownershipStore.js";
import { renameExpiry } from "./expiryStore.js";
import { renameKvmBackupJob } from "./kvmBackupScheduler.js";
import { notifyAdmins, notifyUser } from "./notificationStore.js";
import { logAudit } from "./auditService.js";

// Runs KVM migrations in the background and keeps what refers to the guest by
// its id (ownership, expiry, backup schedule) in step: the id names the host.

const results = new Map(); // old and new vmid -> last result

export { checkMigration };

/** What is running for the guest now and how its last migration ended. */
export function migrationStatus(vmid) {
  const key = String(vmid);
  const cur = activity(key);
  return {
    running: cur?.kind === "migration" ? { state: cur.state, to: cur.to, startedAt: cur.startedAt, progress: cur.progress || null } : null,
    busy: cur && cur.kind !== "migration" ? { kind: cur.kind, state: cur.state } : null,
    last: results.get(key) || null,
  };
}

// Owners always hear about their guest; admins not per guest during an
// evacuation (`quiet`), which sends them one summary instead.
function notify(vmid, payload, { admins = true } = {}) {
  if (admins) notifyAdmins(payload);
  const owner = getOwner(vmid);
  if (owner?.username) notifyUser(owner.username, payload);
}

/**
 * Start a migration. Resolves once the pre-checks passed and the guest is
 * claimed, with { ok, to, done }: the move runs in the background and `done`
 * settles with its result record ({ status: "ok" | "failed", ... }). Rejects
 * with the reason when it cannot start.
 */
export function startKvmMigration(vmid, { targetHostId, mode = null, moveBackups = true, start = null, quiet = false }, actor) {
  const key = String(vmid);
  const cur = activity(key);
  if (cur) {
    return Promise.reject(Object.assign(new Error(`${/^[aeiou]/i.test(cur.kind) ? "An" : "A"} ${cur.kind} of this guest is already ${cur.state || "running"}`), { status: 409 }));
  }
  const who = actor || { username: "system", role: "system" };
  const startedAt = new Date().toISOString();
  return new Promise((resolve, reject) => {
    let claimed = false;
    let finish;
    const done = new Promise((r) => { finish = r; });
    migrateGuest({
      vmid: key,
      targetHostId,
      mode,
      moveBackups,
      start,
      onState: (entry) => {
        if (claimed) return;
        claimed = true;
        resolve({ ok: true, to: entry.to, done });
      },
    }).then(
      (r) => {
        renameOwner(r.fromVmid, r.vmid);
        renameExpiry(r.fromVmid, r.vmid);
        renameKvmBackupJob(r.fromVmid, r.vmid);
        const rec = { status: "ok", at: new Date().toISOString(), startedAt, ...r, error: "" };
        results.set(r.fromVmid, rec);
        results.set(r.vmid, rec);
        finish(rec);
        logAudit({ actor: who, action: "vm.migrate", target: resourceLabel(r.vmid), status: "success", detail: { from: r.from, to: r.host, mode: r.mode, fromVmid: r.fromVmid, backups: r.backups, notes: r.notes } });
        notify(r.vmid, {
          type: r.notes.length ? "warning" : "success",
          title: `${r.name} moved to ${r.host}`,
          message: `${r.name} was migrated ${r.mode === "live" ? "live" : "offline"} from ${r.from} to ${r.host}.${r.notes.length ? ` ${r.notes.join(" ")}` : ""}`,
          link: "/resources",
          meta: { vmid: r.vmid, category: "operations" },
        }, { admins: !quiet });
      },
      (err) => {
        if (!claimed) return reject(err);
        const rec = { status: "failed", at: new Date().toISOString(), startedAt, error: err.message, vmid: key };
        results.set(key, rec);
        finish(rec);
        logAudit({ actor: who, action: "vm.migrate", target: resourceLabel(key), status: "failure", detail: { targetHostId, mode, error: err.message } });
        notify(key, {
          type: "error",
          title: `Migration of ${getOwner(key)?.hostname || resourceLabel(key)} failed`,
          message: `${err.message} The guest stayed where it was.`,
          link: "/resources",
          meta: { vmid: key, category: "operations" },
        }, { admins: !quiet });
      },
    );
  });
}
