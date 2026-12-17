// Resource identity across providers.
//   Proxmox guests keep their numeric VMID (123), as before.
//   KVM guests:     kvm:<hostId>:<domainUuid>
//   KVM templates:  kvmtpl:<hostId>:<volumeName>
// All three are safe in a URL path segment and as a store key.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST_RE = /^[A-Za-z0-9]{1,32}$/;
const VOL_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

export function isKvmRef(v) {
  return typeof v === "string" && v.startsWith("kvm:");
}

export function isKvmTemplateRef(v) {
  return typeof v === "string" && v.startsWith("kvmtpl:");
}

export function kvmRef(hostId, uuid) {
  if (!HOST_RE.test(String(hostId)) || !UUID_RE.test(String(uuid))) throw new Error("invalid KVM ref parts");
  return `kvm:${hostId}:${String(uuid).toLowerCase()}`;
}

export function parseKvmRef(ref) {
  const m = /^kvm:([^:]+):([^:]+)$/.exec(String(ref || ""));
  if (!m || !HOST_RE.test(m[1]) || !UUID_RE.test(m[2])) {
    throw Object.assign(new Error(`Invalid KVM resource id: ${ref}`), { status: 400 });
  }
  return { hostId: m[1], uuid: m[2].toLowerCase() };
}

export function kvmTemplateRef(hostId, volume) {
  if (!HOST_RE.test(String(hostId)) || !VOL_RE.test(String(volume))) throw new Error("invalid KVM template ref parts");
  return `kvmtpl:${hostId}:${volume}`;
}

export function parseKvmTemplateRef(ref) {
  const m = /^kvmtpl:([^:]+):(.+)$/.exec(String(ref || ""));
  if (!m || !HOST_RE.test(m[1]) || !VOL_RE.test(m[2])) {
    throw Object.assign(new Error(`Invalid KVM template id: ${ref}`), { status: 400 });
  }
  return { hostId: m[1], volume: m[2] };
}

/**
 * Normalize an id from a URL, job record or store key: digits become a
 * Proxmox VMID number, KVM refs stay strings, anything else is null.
 */
export function toResourceId(v) {
  if (typeof v === "number") return Number.isInteger(v) && v > 0 ? v : null;
  const s = String(v ?? "").trim();
  if (/^\d+$/.test(s)) return Number(s) > 0 ? Number(s) : null;
  if (isKvmRef(s)) {
    try { parseKvmRef(s); return s; } catch { return null; }
  }
  return null;
}

/** Human label for audit logs and messages. */
export function resourceLabel(id) {
  return isKvmRef(id) ? `KVM ${id.split(":")[2].slice(0, 8)}` : `VMID ${id}`;
}
