import { nanoid } from "nanoid";
import { prisma, fireAndForget } from "../../db/client.js";
import { getBackupTarget } from "../../services/backupTargetStore.js";

// KVM/QEMU hosts managed over SSH + libvirt. Kept in memory (hydrated at boot)
// like the Docker host registry, persisted to the KvmHost table.

const hosts = new Map();

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/;
const ADDRESS_RE = /^[A-Za-z0-9.:\-[\]]{1,253}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
// libvirt object names we pass to virsh (pools, networks, bridges, volumes).
export const LIBVIRT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
// Absolute path, not "/" itself; checked again for "." and ".." segments.
export const BACKUP_DIR_RE = /^(\/[A-Za-z0-9._-]+)+$/;
const URI_RE = /^qemu(\+[a-z]+)?:\/\/[A-Za-z0-9._@:-]*\/(system|session)$/;

function rowToHost(row) {
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    port: row.port || 22,
    sshUser: row.sshUser || "root",
    sshPrivateKey: row.sshPrivateKey || "",
    hostKeySha256: row.hostKeySha256 || "",
    libvirtUri: row.libvirtUri || "qemu:///system",
    storagePool: row.storagePool || "default",
    templatePool: row.templatePool || "default",
    network: row.network || "default",
    backupDir: row.backupDir || "",
    offsiteTargetId: row.offsiteTargetId || "",
    templates: row.templates && typeof row.templates === "object" ? row.templates : {},
    enabled: row.enabled !== false,
    maintenance: !!row.maintenance,
    createdAt: row.createdAt?.toISOString?.() || row.createdAt,
    updatedAt: row.updatedAt?.toISOString?.() || row.updatedAt,
  };
}

export async function hydrateKvmHosts() {
  const rows = await prisma.kvmHost.findMany();
  hosts.clear();
  for (const row of rows) hosts.set(row.id, rowToHost(row));
}

function persist(host) {
  const data = {
    name: host.name,
    address: host.address,
    port: host.port,
    sshUser: host.sshUser,
    sshPrivateKey: host.sshPrivateKey || "",
    hostKeySha256: host.hostKeySha256 || "",
    libvirtUri: host.libvirtUri,
    storagePool: host.storagePool,
    templatePool: host.templatePool,
    network: host.network,
    backupDir: host.backupDir || "",
    offsiteTargetId: host.offsiteTargetId || "",
    templates: host.templates || {},
    enabled: host.enabled !== false,
    maintenance: !!host.maintenance,
  };
  fireAndForget(
    prisma.kvmHost.upsert({
      where: { id: host.id },
      create: { id: host.id, ...data, createdAt: new Date(host.createdAt) },
      update: data,
    }),
    "kvm-host",
  );
}

/** Public view: never exposes the private key. */
export function sanitizeKvmHost(host) {
  if (!host) return null;
  const { sshPrivateKey, ...rest } = host;
  return { ...rest, hasPrivateKey: !!String(sshPrivateKey || "").trim() };
}

export function listKvmHosts() {
  return [...hosts.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function enabledKvmHosts() {
  return listKvmHosts().filter((h) => h.enabled);
}

/** Hosts that take new guests, restores and migrations: enabled and not in maintenance. */
export function placeableKvmHosts() {
  return enabledKvmHosts().filter((h) => !h.maintenance);
}

/** Refuse new guests on a host in maintenance mode. */
export function assertPlaceable(host) {
  if (host?.maintenance) {
    throw Object.assign(new Error(`KVM host "${host.name}" is in maintenance mode and takes no new guests`), { status: 409 });
  }
  return host;
}

/** Full record including the private key: for server-side use only. */
export function getKvmHost(id) {
  return hosts.get(String(id)) || null;
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function validate(input, { partial = false } = {}) {
  const out = {};
  const has = (k) => input[k] !== undefined;
  if (!partial || has("name")) {
    const name = String(input.name || "").trim();
    if (!NAME_RE.test(name)) throw badRequest("Name: 1-63 letters, digits, spaces, '.', '_' or '-'");
    out.name = name;
  }
  if (!partial || has("address")) {
    const address = String(input.address || "").trim();
    if (!ADDRESS_RE.test(address)) throw badRequest("Address must be a host name or IP address");
    out.address = address;
  }
  if (has("port")) {
    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest("Port must be 1-65535");
    out.port = port;
  }
  if (has("sshUser")) {
    const u = String(input.sshUser || "").trim() || "root";
    if (!USER_RE.test(u)) throw badRequest("SSH user is not a valid Linux user name");
    out.sshUser = u;
  }
  if (has("sshPrivateKey")) {
    const key = String(input.sshPrivateKey || "").replace(/\r\n/g, "\n").trim();
    if (key && !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) throw badRequest("SSH private key must be in PEM/OpenSSH format");
    if (key) out.sshPrivateKey = `${key}\n`;
  }
  if (has("libvirtUri")) {
    const uri = String(input.libvirtUri || "").trim() || "qemu:///system";
    if (!URI_RE.test(uri)) throw badRequest("libvirt URI must look like qemu:///system");
    out.libvirtUri = uri;
  }
  for (const k of ["storagePool", "templatePool"]) {
    if (has(k)) {
      const v = String(input[k] || "").trim() || "default";
      if (!LIBVIRT_NAME_RE.test(v)) throw badRequest(`${k} is not a valid libvirt pool name`);
      out[k] = v;
    }
  }
  if (has("network")) {
    const v = String(input.network || "").trim() || "default";
    const name = v.startsWith("bridge:") ? v.slice(7) : v;
    if (!LIBVIRT_NAME_RE.test(name)) throw badRequest("Network must be a libvirt network name or bridge:<name>");
    out.network = v;
  }
  if (has("offsiteTargetId")) {
    const id = String(input.offsiteTargetId || "").trim();
    if (id && !getBackupTarget(id)) throw badRequest("Unknown off-site backup target");
    out.offsiteTargetId = id;
  }
  if (has("backupDir")) {
    const dir = String(input.backupDir || "").trim().replace(/\/+$/, "");
    if (dir && (!BACKUP_DIR_RE.test(dir) || dir.split("/").some((seg) => seg === "." || seg === ".."))) {
      throw badRequest("Backup directory must be an absolute path of letters, digits, '.', '_', '-' and '/', e.g. /var/lib/libvirt/backups");
    }
    out.backupDir = dir;
  }
  if (has("enabled")) out.enabled = input.enabled !== false;
  if (has("maintenance")) out.maintenance = input.maintenance === true;
  return out;
}

export function createKvmHost(input) {
  const v = validate(input);
  const now = new Date().toISOString();
  const host = {
    id: nanoid(10).replace(/[^A-Za-z0-9]/g, "x"),
    port: 22,
    sshUser: "root",
    sshPrivateKey: "",
    hostKeySha256: "",
    libvirtUri: "qemu:///system",
    storagePool: "default",
    templatePool: "default",
    network: "default",
    backupDir: "",
    offsiteTargetId: "",
    templates: {},
    enabled: true,
    maintenance: false,
    createdAt: now,
    updatedAt: now,
    ...v,
  };
  if (!host.sshPrivateKey) throw badRequest("An SSH private key is required");
  hosts.set(host.id, host);
  persist(host);
  return host;
}

export function updateKvmHost(id, input) {
  const host = getKvmHost(id);
  if (!host) throw Object.assign(new Error("KVM host not found"), { status: 404 });
  const v = validate(input, { partial: true });
  // Pointing the record at another machine invalidates the pinned host key.
  if ((v.address && v.address !== host.address) || (v.port && v.port !== host.port)) {
    v.hostKeySha256 = "";
  }
  Object.assign(host, v, { updatedAt: new Date().toISOString() });
  persist(host);
  return host;
}

export function pinHostKey(id, fingerprint) {
  const host = getKvmHost(id);
  if (!host) return null;
  host.hostKeySha256 = String(fingerprint || "");
  host.updatedAt = new Date().toISOString();
  persist(host);
  return host;
}

export function setTemplateMeta(id, volume, meta) {
  const host = getKvmHost(id);
  if (!host) throw Object.assign(new Error("KVM host not found"), { status: 404 });
  if (!LIBVIRT_NAME_RE.test(String(volume || ""))) throw badRequest("Invalid volume name");
  const osName = String(meta?.osName || "").trim().slice(0, 80);
  const credUser = String(meta?.credUser || "").trim();
  if (credUser && !USER_RE.test(credUser)) throw badRequest("Login user is not a valid Linux user name");
  const packageManager = ["apt", "dnf", "yum", "zypper", "apk"].includes(meta?.packageManager) ? meta.packageManager : "apt";
  const next = { ...(host.templates || {}) };
  if (!osName) delete next[volume];
  else next[volume] = { osName, credUser: credUser || "root", packageManager };
  host.templates = next;
  host.updatedAt = new Date().toISOString();
  persist(host);
  return host;
}

export function deleteKvmHost(id) {
  const host = getKvmHost(id);
  if (!host) return false;
  hosts.delete(host.id);
  fireAndForget(prisma.kvmHost.delete({ where: { id: host.id } }), "kvm-host-delete");
  return true;
}
