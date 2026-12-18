import path from "node:path";
import crypto from "node:crypto";
import { exec, execStream, openReadStream } from "./sshExec.js";
import { kvmContext } from "./kvmDriver.js";
import { prepareBrowse, onSetsRemoved } from "./kvmBackup.js";

// File-level restore: browse a KVM backup set and download files or folders.
//
// The set's disks are opened read-only with libguestfs (guestfish --listen) on
// the KVM host. Its filesystems are mounted inside the libguestfs appliance
// (the guest OS with its own mount layout at /os, other filesystems at /volN)
// and exposed on the host with FUSE (mount-local). Listing and downloads then
// use plain POSIX tools over SSH. Nothing from the guest runs on the host.
//
// Guest data is untrusted: a symlink in the guest such as /etc/x -> /etc/shadow
// would point at the HOST's file once the tree is mounted on the host. Every
// path is therefore resolved with realpath on the host and must stay inside the
// volume's mount; symlinks are listed, never followed out of it.
//
// One appliance per open set; a session closes after IDLE_MS without use, when
// a newer one pushes it out (MAX_PER_HOST), or when its backup is deleted.

const IDLE_MS = 15 * 60 * 1000;
const MAX_PER_HOST = 2;
const MAX_ENTRIES = 5000;
const OPEN_TIMEOUT_MS = 6 * 60 * 1000; // first start builds the appliance; slow without KVM
const VOLUME_RE = /^(os|vol[1-9][0-9]?)$/;
const DEV_RE = /^\/dev\/[A-Za-z0-9/_.:+-]+$/;
const BTRFS_RE = /^btrfsvol:(\/dev\/[A-Za-z0-9/_.:+-]+?)\/(.+)$/;
const SKIP_FS = new Set(["swap", "unknown", "LVM2_member", "crypto_LUKS", "linux_raid_member", "zfs_member"]);

function err(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

// --- pure helpers (unit-tested) ---------------------------------------------------------------

/** Parse the open script's report: { pid, mnt, roots, product, mountpoints, filesystems }. */
export function parseInspection(text) {
  const out = { pid: null, mnt: "", roots: [], product: "", mountpoints: [], filesystems: [] };
  for (const line of String(text).split("\n")) {
    const m = /^@@(\w+) ?(.*)$/.exec(line);
    if (!m) continue;
    const [, tag, rest] = m;
    if (tag === "PID" && /^\d+$/.test(rest)) out.pid = Number(rest);
    else if (tag === "MNT") out.mnt = rest;
    else if (tag === "ROOT" && rest) out.roots.push(rest);
    else if (tag === "PRODUCT") out.product = rest;
    else if (tag === "MP" || tag === "FS") {
      const i = rest.lastIndexOf(": ");
      if (i <= 0) continue;
      const a = rest.slice(0, i);
      const b = rest.slice(i + 2);
      if (tag === "MP") out.mountpoints.push({ mountpoint: a, device: b });
      else out.filesystems.push({ device: a, fstype: b });
    }
  }
  return out;
}

function deviceOk(dev) {
  return DEV_RE.test(dev) || BTRFS_RE.test(dev);
}

function mountOp(device, mp) {
  const b = BTRFS_RE.exec(device);
  if (b) return { device: b[1], mp, options: `ro,subvol=${b[2]}` };
  return { device, mp, options: "" };
}

/** Guest mountpoints we are willing to recreate inside the appliance. */
function mountpointOk(mp) {
  if (!mp.startsWith("/") || mp.length > 200 || /[\0\n]/.test(mp)) return false;
  return !mp.split("/").some((seg) => seg === "." || seg === "..");
}

/**
 * Decide what to mount where in the appliance. The first OS found is mounted
 * at /os with its own fstab layout; every other filesystem gets /volN.
 * Returns { volumes: [{ id, label, device, fstype }], mkdirs: [...], mounts: [{ device, mp, options }] }.
 */
export function planMounts(info) {
  const volumes = [];
  const mkdirs = [];
  const mounts = [];
  const used = new Set();
  const types = new Map(info.filesystems.map((f) => [f.device, f.fstype]));
  const root = info.roots.find(deviceOk);
  if (root) {
    const mps = info.mountpoints
      .filter((m) => mountpointOk(m.mountpoint) && deviceOk(m.device))
      .sort((a, b) => a.mountpoint.length - b.mountpoint.length);
    if (!mps.some((m) => m.mountpoint === "/")) mps.unshift({ mountpoint: "/", device: root });
    mkdirs.push("/os");
    for (const m of mps) {
      mounts.push(mountOp(m.device, m.mountpoint === "/" ? "/os" : `/os${m.mountpoint}`));
      used.add(m.device);
    }
    volumes.push({ id: "os", label: info.product || "Guest OS", device: root, fstype: types.get(root) || "" });
  }
  let n = 0;
  for (const f of info.filesystems) {
    if (used.has(f.device) || SKIP_FS.has(f.fstype) || !deviceOk(f.device)) continue;
    if (n >= 50) break;
    n += 1;
    const id = `vol${n}`;
    mkdirs.push(`/${id}`);
    mounts.push(mountOp(f.device, `/${id}`));
    volumes.push({ id, label: `${f.device.replace(/^btrfsvol:/, "")} (${f.fstype})`, device: f.device, fstype: f.fstype });
  }
  return { volumes, mkdirs, mounts };
}

/** A browse path from the UI: absolute, normalised, no NUL. "/" is the volume's root. */
export function cleanPath(p) {
  const s = String(p ?? "/");
  if (s.includes("\0") || s.length > 4096) throw err("Invalid path");
  const norm = path.posix.normalize(`/${s}`);
  return norm.length > 1 ? norm.replace(/\/+$/, "") : "/";
}

const TYPES = { f: "file", d: "dir", l: "link" };

/** Parse `find -printf '%y\0%s\0%T@\0%l\0%f\0'` output into entries, folders first. */
export function parseEntries(buf, max = MAX_ENTRIES) {
  const parts = buf.toString("utf8").split("\0");
  const entries = [];
  for (let i = 0; i + 4 < parts.length && entries.length < max; i += 5) {
    const [y, size, mtime, target, name] = parts.slice(i, i + 5);
    if (!name || name === "." || name === "..") continue;
    entries.push({
      name,
      type: TYPES[y] || "other",
      size: y === "f" ? Number(size) || 0 : null,
      mtime: Number(mtime) ? new Date(Math.round(Number(mtime) * 1000)).toISOString() : null,
      ...(y === "l" ? { target } : {}),
      ...(name.includes("\uFFFD") ? { unreadableName: true } : {}),
    });
  }
  const truncated = parts.length > max * 5 + 1;
  const rank = (e) => (e.type === "dir" ? 0 : 1);
  entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return { entries, truncated };
}

// --- host scripts -------------------------------------------------------------------------------

// $1 mount name, then disk files. Starts guestfish, inspects, prints @@ lines.
const OPEN_SCRIPT = `
set -u
name="$1"; shift
export LIBGUESTFS_BACKEND="\${LIBGUESTFS_BACKEND:-direct}"
export LIBGUESTFS_MEMSIZE="\${LIBGUESTFS_MEMSIZE:-768}"
command -v guestfish >/dev/null 2>&1 || { echo "guestfish is not installed on this host: install libguestfs-tools (Debian/Ubuntu) or guestfs-tools (RHEL/Fedora)" >&2; exit 3; }
base=/run/nexus-forge/browse
if ! { mkdir -p "$base" 2>/dev/null && [ -w "$base" ]; }; then base="\${TMPDIR:-/tmp}/nexus-forge-browse-$(id -u)"; mkdir -p "$base" || exit 1; fi
chmod 700 "$base"
mnt="$base/$name"
mkdir -p "$mnt" || exit 1
n=$#
for d in "$@"; do set -- "$@" --format=qcow2 -a "$d"; done
shift "$n"
# stderr goes to a file: the daemon guestfish forks would keep a pipe open.
out=$(guestfish --listen --ro "$@" </dev/null 2>"$mnt.err") || { cat "$mnt.err" >&2; rm -f "$mnt.err"; exit 1; }
pid=$(printf '%s\\n' "$out" | sed -n 's/^GUESTFISH_PID=\\([0-9][0-9]*\\).*/\\1/p')
[ -n "$pid" ] || { echo "guestfish did not start: $out" >&2; exit 1; }
echo "$pid" > "$mnt.pid"
echo "@@PID $pid"
echo "@@MNT $mnt"
g() { guestfish --remote="$pid" -- "$@"; }
if ! g run >/dev/null 2>"$mnt.err"; then
  cat "$mnt.err" >&2; rm -f "$mnt.err"
  g exit >/dev/null 2>&1; kill "$pid" 2>/dev/null
  echo "The libguestfs appliance did not start. Run libguestfs-test-tool on the host to see why." >&2
  exit 1
fi
rm -f "$mnt.err"
roots=$(g inspect-os 2>/dev/null)
for r in $roots; do echo "@@ROOT $r"; done
r=$(printf '%s\\n' "$roots" | head -n 1)
if [ -n "$r" ]; then
  echo "@@PRODUCT $(g inspect-get-product-name "$r" 2>/dev/null | head -n 1)"
  g inspect-get-mountpoints "$r" 2>/dev/null | sed 's/^/@@MP /'
fi
g list-filesystems 2>/dev/null | sed 's/^/@@FS /'
`;

// $1 pid, $2 mnt, then mkmountpoints up to "--", then device/mountpoint/options triples.
const MOUNT_SCRIPT = `
set -u
pid="$1"; mnt="$2"; shift 2
g() { guestfish --remote="$pid" -- "$@"; }
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do g mkmountpoint "$1" >/dev/null 2>&1; shift; done
[ "$#" -gt 0 ] && shift
while [ "$#" -ge 3 ]; do
  if [ -n "$3" ]; then g mount-options "$3" "$1" "$2" >/dev/null 2>&1 || echo "@@FAILED $2"
  else g mount-ro "$1" "$2" >/dev/null 2>&1 || echo "@@FAILED $2"; fi
  shift 3
done
g mount-local "$mnt" readonly:true || exit 1
setsid nohup guestfish --remote="$pid" -- mount-local-run </dev/null >/dev/null 2>&1 &
i=0
while ! mountpoint -q "$mnt"; do
  i=$((i + 1)); [ "$i" -gt 100 ] && { echo "The FUSE mount did not appear (is /dev/fuse available?)" >&2; exit 1; }
  sleep 0.2
done
echo "@@OK"
`;

// $1 mnt. Unmount, stop guestfish (only if the pid really is guestfish), clean up.
const CLOSE_SCRIPT = `
mnt="$1"
if mountpoint -q "$mnt" 2>/dev/null; then
  guestunmount "$mnt" >/dev/null 2>&1 || fusermount -u "$mnt" >/dev/null 2>&1 || fusermount3 -u "$mnt" >/dev/null 2>&1 || umount "$mnt" >/dev/null 2>&1
fi
if [ -f "$mnt.pid" ]; then
  pid=$(cat "$mnt.pid")
  case "$pid" in *[!0-9]*|"") ;; *)
    if [ "$(cat /proc/$pid/comm 2>/dev/null)" = guestfish ]; then
      guestfish --remote="$pid" -- exit >/dev/null 2>&1
      sleep 1
      [ "$(cat /proc/$pid/comm 2>/dev/null)" = guestfish ] && kill "$pid" 2>/dev/null
    fi ;;
  esac
  rm -f "$mnt.pid"
fi
rmdir "$mnt" 2>/dev/null
exit 0
`;

// Close every session on the host (used once after Nexus Forge starts: they are orphans).
const SWEEP_SCRIPT = `
for base in /run/nexus-forge/browse "\${TMPDIR:-/tmp}/nexus-forge-browse-$(id -u)"; do
  [ -d "$base" ] || continue
  for p in "$base"/*.pid; do
    [ -f "$p" ] || continue
    sh -c "$1" sh "\${p%.pid}"
  done
done
exit 0
`;

// $1 volume root, $2 path inside it. Resolve and confine; print the real path.
const CONFINE = `
root=$(realpath -e -- "$1" 2>/dev/null) || { echo "@@ERR gone"; exit 0; }
p=$(realpath -e -- "$root$2" 2>/dev/null) || { echo "@@ERR notfound"; exit 0; }
case "$p" in "$root"|"$root"/*) ;; *) echo "@@ERR outside"; exit 0 ;; esac
`;

const LIST_SCRIPT = `${CONFINE}
[ -d "$p" ] || { echo "@@ERR notdir"; exit 0; }
echo "@@OK"
find -P "$p" -mindepth 1 -maxdepth 1 -printf '%y\\0%s\\0%T@\\0%l\\0%f\\0' 2>/dev/null | head -z -n "$3"
`;

const STAT_SCRIPT = `${CONFINE}
if [ -f "$p" ]; then echo "@@FILE $(stat -c %s -- "$p")"; printf '%s' "$p"
elif [ -d "$p" ]; then echo "@@DIR"; printf '%s' "$p"
else echo "@@ERR special"; fi
`;

const TAR_SCRIPT = `${CONFINE}
[ -d "$p" ] || { echo "not a folder" >&2; exit 1; }
cd -- "$p" || exit 1
exec tar --one-file-system -czf - .
`;

const ERRORS = {
  gone: ["This browse session has ended. Open the backup again.", 410],
  notfound: ["No such file or folder in the backup", 404],
  outside: ["That path leads outside the backup (a symlink to an absolute path?)", 400],
  notdir: ["Not a folder", 400],
  special: ["Only files and folders can be downloaded", 400],
};

function checkReply(stdout) {
  const m = /^@@ERR (\w+)/.exec(stdout);
  if (m) {
    const [msg, status] = ERRORS[m[1]] || ["Path error", 400];
    throw err(msg, status);
  }
}

// --- sessions -----------------------------------------------------------------------------------

const sessions = new Map(); // `${hostId}/${uuid}/${id}` -> session
const swept = new Set(); // host ids cleaned of orphans since start

function keyOf(hostId, uuid, id) {
  return `${hostId}/${uuid}/${id}`;
}

function publicView(s) {
  return { id: s.id, volumes: s.volumes, failed: s.failed, openedAt: s.openedAt, product: s.product };
}

async function closeSession(s, reason = "") {
  if (s.closing) return s.closing;
  sessions.delete(s.key);
  clearTimeout(s.timer);
  s.closing = exec(s.host, ["sh", "-c", CLOSE_SCRIPT, "sh", s.mnt], { check: false, timeoutMs: 60_000 })
    .catch((e) => console.warn(`[file-restore] closing ${s.key} failed: ${e.message}`));
  if (reason) console.log(`[file-restore] closed ${s.key} (${reason})`);
  return s.closing;
}

function touchSession(s) {
  s.lastUsed = Date.now();
  clearTimeout(s.timer);
  s.timer = setTimeout(() => closeSession(s, "idle"), IDLE_MS);
  s.timer.unref?.();
}

async function sweepOnce(host) {
  if (swept.has(host.id)) return;
  swept.add(host.id);
  await exec(host, ["sh", "-c", SWEEP_SCRIPT, "sh", CLOSE_SCRIPT], { check: false, timeoutMs: 120_000 }).catch(() => {});
}

async function startSession(host, uuid, id, key) {
  await sweepOnce(host);
  // Keep at most MAX_PER_HOST appliances per host: each takes ~0.75 GiB of RAM.
  const onHost = [...sessions.values()].filter((s) => s.host.id === host.id && s.ready).sort((a, b) => a.lastUsed - b.lastUsed);
  while (onHost.length >= MAX_PER_HOST) await closeSession(onHost.shift(), "too many open");

  const { files } = await prepareBrowse(host, uuid, id);
  const name = `${uuid}.${id}`;
  const { stdout } = await exec(host, ["sh", "-c", OPEN_SCRIPT, "sh", name, ...files], { timeoutMs: OPEN_TIMEOUT_MS });
  const info = parseInspection(stdout);
  if (!info.pid || !info.mnt) throw new Error("Could not start libguestfs on the host");
  const s = { key, host, uuid, id, mnt: info.mnt, pid: info.pid, product: info.product, lastUsed: Date.now(), openedAt: new Date().toISOString() };
  try {
    const plan = planMounts(info);
    if (!plan.volumes.length) throw err("No filesystem in this backup can be read (encrypted, or an unknown format?)", 422);
    const args = [...plan.mkdirs, "--", ...plan.mounts.flatMap((m) => [m.device, m.mp, m.options])];
    const { stdout: out } = await exec(host, ["sh", "-c", MOUNT_SCRIPT, "sh", String(info.pid), info.mnt, ...args], { timeoutMs: 120_000 });
    const failed = [...out.matchAll(/^@@FAILED (.*)$/gm)].map((m) => m[1]);
    // A volume whose own root did not mount is not offered.
    s.volumes = plan.volumes.filter((v) => !failed.includes(v.id === "os" ? "/os" : `/${v.id}`));
    s.failed = failed.filter((mp) => mp.startsWith("/os/")).map((mp) => mp.slice(3));
    if (!s.volumes.length) throw err("None of the backup's filesystems could be mounted", 422);
    s.ready = true;
    return s;
  } catch (e) {
    await closeSession(s);
    throw e;
  }
}

/** Open (or reuse) a browse session of backup `id`. */
export async function openBrowse({ vmid, id }) {
  const { host, uuid } = kvmContext(vmid);
  const key = keyOf(host.id, uuid, id);
  let s = sessions.get(key);
  if (!s) {
    s = { key, host, pending: null, lastUsed: Date.now() };
    sessions.set(key, s);
    s.pending = startSession(host, uuid, id, key).then(
      (ready) => { Object.assign(s, ready, { pending: null }); touchSession(s); return s; },
      (e) => { sessions.delete(key); throw e; },
    );
  }
  if (s.pending) await s.pending;
  touchSession(s);
  return publicView(s);
}

function sessionFor(vmid, id) {
  const { host, uuid } = kvmContext(vmid);
  const s = sessions.get(keyOf(host.id, uuid, id));
  if (!s || !s.ready) throw err("This backup is not open for browsing. Open it again.", 410);
  touchSession(s);
  return s;
}

function volumeRoot(s, volume) {
  if (!VOLUME_RE.test(String(volume)) || !s.volumes.some((v) => v.id === volume)) throw err("Unknown volume");
  return `${s.mnt}/${volume}`;
}

/** List a folder: { path, entries, truncated }. */
export async function listBrowse({ vmid, id, volume, path: p }) {
  const s = sessionFor(vmid, id);
  const rel = cleanPath(p);
  const { stdout } = await exec(s.host, ["sh", "-c", LIST_SCRIPT, "sh", volumeRoot(s, volume), rel === "/" ? "" : rel, String((MAX_ENTRIES + 1) * 5)], { timeoutMs: 120_000 });
  checkReply(stdout);
  const body = stdout.slice(stdout.indexOf("@@OK\n") + 5);
  return { path: rel, ...parseEntries(Buffer.from(body, "utf8")) };
}

/**
 * Resolve a file or folder for download: { kind: "file", size, name, open() }
 * or { kind: "dir", name, open() }. open() resolves a readable stream.
 */
export async function resolveDownload({ vmid, id, volume, path: p }) {
  const s = sessionFor(vmid, id);
  const rel = cleanPath(p);
  const root = volumeRoot(s, volume);
  const arg = rel === "/" ? "" : rel;
  const { stdout } = await exec(s.host, ["sh", "-c", STAT_SCRIPT, "sh", root, arg]);
  checkReply(stdout);
  const nl = stdout.indexOf("\n");
  const head = stdout.slice(0, nl);
  const real = stdout.slice(nl + 1);
  const base = rel === "/" ? (volume === "os" ? "root" : volume) : path.posix.basename(rel);
  if (head.startsWith("@@FILE ")) {
    return {
      kind: "file",
      name: base,
      size: Number(head.slice(7)) || 0,
      open: async () => { touchSession(s); return (await openReadStream(s.host, real)).stream; },
    };
  }
  return {
    kind: "dir",
    name: `${base}.tar.gz`,
    open: async () => { touchSession(s); return execStream(s.host, ["sh", "-c", TAR_SCRIPT, "sh", root, arg]); },
  };
}

/** Close a browse session (no error if it is not open). */
export async function closeBrowse({ vmid, id }) {
  const { host, uuid } = kvmContext(vmid);
  const s = sessions.get(keyOf(host.id, uuid, id));
  if (s?.pending) await s.pending.catch(() => {});
  if (s) await closeSession(s, "closed");
}

/** Sessions of a guest (for the backup dialog). */
export function browseSessions(vmid) {
  const { host, uuid } = kvmContext(vmid);
  return [...sessions.values()].filter((s) => s.ready && s.host.id === host.id && s.uuid === uuid).map((s) => s.id);
}

// Backup sets that are about to be deleted (or pruned) may be open, and an open
// incremental set reads its parents: close every session of the guest first.
onSetsRemoved(async (host, uuid) => {
  const open = [...sessions.values()].filter((s) => s.host.id === host.id && s.uuid === uuid);
  await Promise.all(open.map(async (s) => {
    if (s.pending) await s.pending.catch(() => {});
    return closeSession(s, "backup removed");
  }));
});

// --- download tickets -------------------------------------------------------------------------

const TICKET_MS = 60_000;
const tickets = new Map(); // ticket -> { userId, args, expires }

/** A one-time, short-lived download URL token, so the browser can download without the API header. */
export function createDownloadTicket(user, args) {
  const now = Date.now();
  for (const [t, v] of tickets) if (v.expires < now) tickets.delete(t);
  const ticket = crypto.randomBytes(24).toString("base64url");
  tickets.set(ticket, { user: { id: user.id, username: user.username, role: user.role }, args, expires: now + TICKET_MS });
  return ticket;
}

export function redeemDownloadTicket(ticket) {
  const t = tickets.get(String(ticket));
  tickets.delete(String(ticket));
  if (!t || t.expires < Date.now()) return null;
  return t;
}
