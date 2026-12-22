import crypto from "crypto";
import { exec } from "./sshExec.js";
import { getKvmHost, enabledKvmHosts, assertPlaceable } from "./kvmHostStore.js";
import { buildDomainXml, buildVolumeXml, metadataXml, parseMetadata, META_NS, META_KEY } from "./domainXml.js";
import { uploadSeed, metaData, minimalUserData, ensureGuestAgent } from "./seedIso.js";
import { kvmRef, parseKvmRef, parseKvmTemplateRef } from "../refs.js";
import { buildBootstrapUserData } from "../../services/cloudInitService.js";

// KVM/QEMU provider. Implements the same function names and argument shapes as
// providers/proxmox/proxmoxService.js (the provider contract, see
// providers/contract.js), with `vmid` holding a "kvm:<hostId>:<uuid>" ref.
// Everything runs as `virsh -c <uri> ...` over SSH: no agent on the host.

export const PROVIDER = "kvm";

export const capabilities = Object.freeze({
  provider: PROVIDER,
  vms: true,
  containers: false,
  snapshots: true,
  snapshotRam: true,
  backups: false, // per host: see capabilitiesForHost
  resize: true,
  attachDisk: true,
  console: "vnc",
  tags: true,
  cloudInit: true,
});

/** Capabilities of guests on one host: backups need a backup directory. */
export function capabilitiesForHost(hostId) {
  const host = getKvmHost(hostId);
  return { ...capabilities, backups: !!host?.backupDir };
}

function unsupported(what) {
  return Object.assign(new Error(`${what} is not supported on KVM hosts`), { status: 400 });
}

function hostOrThrow(hostId) {
  const host = getKvmHost(hostId);
  if (!host) throw Object.assign(new Error(`KVM host ${hostId} is not registered`), { status: 404 });
  if (!host.enabled) throw Object.assign(new Error(`KVM host "${host.name}" is disabled`), { status: 409 });
  return host;
}

function ctx(vmid) {
  const { hostId, uuid } = parseKvmRef(vmid);
  return { host: hostOrThrow(hostId), uuid };
}

export function virsh(host, args, opts) {
  return exec(host, ["virsh", "-q", "-c", host.libvirtUri || "qemu:///system", ...args], opts);
}

// --- state & metadata ---------------------------------------------------------

// Disk target of the cloud-init seed; "sda" is where early builds put it.
const SEED_TARGET = "vdz";
const SEED_TARGETS = new Set([SEED_TARGET, "sda"]);

// libvirt virDomainState: 1 running, 2 blocked, 3 paused, 4 shutting down,
// 5 shut off, 6 crashed, 7 pmsuspended.
export function stateName(code) {
  const n = Number(code);
  if (n === 1 || n === 2 || n === 4) return "running";
  if (n === 3 || n === 7) return "paused";
  return "stopped";
}

/** Parse `virsh domstats --raw` output for one domain into a flat object. */
export function parseDomstats(text) {
  const out = { name: null, stats: {} };
  for (const line of String(text || "").split("\n")) {
    const d = /^Domain:\s*'(.*)'\s*$/.exec(line.trim());
    if (d) { out.name = d[1]; continue; }
    const kv = /^\s*([A-Za-z0-9_.]+)=(.*)$/.exec(line);
    if (kv) out.stats[kv[1]] = kv[2];
  }
  return out;
}

function guestFromStats(hostId, uuid, parsed, meta) {
  const s = parsed.stats;
  const blockCount = Number(s["block.count"] || 0);
  let maxdisk = 0;
  for (let i = 0; i < blockCount; i += 1) {
    const name = s[`block.${i}.name`] || "";
    if (/^(vd|sd|hd)[a-z]+$/.test(name) && !SEED_TARGETS.has(name)) maxdisk += Number(s[`block.${i}.capacity`] || 0);
  }
  return {
    vmid: kvmRef(hostId, uuid),
    name: meta.hostname || parsed.name,
    domain: parsed.name,
    status: stateName(s["state.state"]),
    cpus: Number(s["vcpu.current"] || s["vcpu.maximum"] || 0) || null,
    maxmem: Number(s["balloon.maximum"] || 0) * 1024 || null,
    mem: Number(s["balloon.current"] || 0) * 1024 || null,
    maxdisk: maxdisk || null,
    uptime: null,
    tags: meta.tags || "",
    template: meta.template === "1" ? 1 : 0,
    provider: PROVIDER,
    hostId,
  };
}

async function readMeta(host, uuid) {
  const { stdout, code } = await virsh(host, ["metadata", uuid, "--uri", META_NS], { check: false });
  return code === 0 ? parseMetadata(stdout) : {};
}

async function writeMeta(host, uuid, patch) {
  const current = await readMeta(host, uuid);
  const next = { ...current, ...patch };
  const running = (await domState(host, uuid)) === "running";
  const args = ["metadata", uuid, "--uri", META_NS, "--key", META_KEY, "--set", metadataXml(next), "--config"];
  if (running) args.push("--live");
  await virsh(host, args);
  return next;
}

/** Rows of `virsh domblklist --details`: [{ type, device, target, source }]. */
export function parseBlockList(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4 || cols[0] === "Type" || /^-+$/.test(cols[0])) continue;
    const [type, device, target, ...rest] = cols;
    out.push({ type, device, target, source: rest.join(" ") });
  }
  return out;
}

/** Names from `virsh checkpoint-list --name --topological` (parents first). */
export function parseNameList(text) {
  return String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);
}

/**
 * Remove a guest's backup checkpoints (the dirty bitmaps behind incremental
 * backups). QEMU cannot revert an internal snapshot while a disk has bitmaps,
 * and qemu-img will not resize such a disk. The next backup is then a full one.
 * libvirt 10 deletes checkpoints of a shut-off guest only as metadata, so the
 * bitmaps are then removed from the disks with qemu-img.
 */
/**
 * Delete one checkpoint of a running guest. If QEMU no longer has its bitmap
 * (QEMU drops inconsistent bitmaps after a crash), libvirt cannot delete it
 * and only its metadata is removed.
 */
async function deleteCheckpoint(host, uuid, name) {
  try {
    await virsh(host, ["checkpoint-delete", uuid, name]);
  } catch (err) {
    if (!/not found in backing chain|bitmap .* not found/i.test(err.message)) throw err;
    await virsh(host, ["checkpoint-delete", uuid, name, "--metadata"]);
  }
}

async function dropCheckpoints(host, uuid) {
  const { stdout, code } = await virsh(host, ["checkpoint-list", uuid, "--name", "--topological"], { check: false });
  const names = code === 0 ? parseNameList(stdout) : [];
  if (!names.length) return 0;
  if ((await domState(host, uuid)) !== "stopped") {
    for (const n of [...names].reverse()) await deleteCheckpoint(host, uuid, n);
    return names.length;
  }
  const { stdout: blk } = await virsh(host, ["domblklist", uuid, "--details", "--inactive"]);
  const files = parseBlockList(blk).filter((b) => b.type === "file" && b.device === "disk" && b.source !== "-");
  for (const n of names) {
    await virsh(host, ["checkpoint-delete", uuid, n, "--metadata"]);
    for (const f of files) await exec(host, ["qemu-img", "bitmap", "--remove", f.source, n], { check: false });
  }
  return names.length;
}

async function domState(host, uuid) {
  const { stdout } = await virsh(host, ["domstate", uuid]);
  const s = stdout.trim().toLowerCase();
  if (s.startsWith("running") || s.startsWith("in shutdown") || s.startsWith("blocked")) return "running";
  if (s.startsWith("paused") || s.startsWith("pmsuspended")) return "paused";
  return "stopped";
}

async function domStats(host, uuid) {
  const { stdout } = await virsh(host, ["domstats", "--raw", uuid]);
  return parseDomstats(stdout);
}

// --- inventory -----------------------------------------------------------------

// Constant script: lists every domain with its stats and our metadata in one
// SSH round trip. $1 is the libvirt URI, validated when the host was saved.
const INVENTORY_SCRIPT = [
  'uri="$1"; ns="$2"',
  'for u in $(virsh -q -c "$uri" list --all --uuid); do',
  '  echo "@@DOM $u"',
  '  virsh -q -c "$uri" domstats --raw "$u" 2>/dev/null',
  '  printf "@@META "',
  '  virsh -q -c "$uri" metadata "$u" --uri "$ns" 2>/dev/null | tr -d "\\n"',
  "  echo",
  "done",
].join("\n");

export function parseInventory(hostId, text) {
  const guests = [];
  for (const chunk of String(text || "").split("@@DOM ").slice(1)) {
    const nl = chunk.indexOf("\n");
    const uuid = chunk.slice(0, nl < 0 ? undefined : nl).trim();
    if (!/^[0-9a-f-]{36}$/i.test(uuid)) continue;
    const metaIdx = chunk.indexOf("@@META ");
    const statsText = metaIdx >= 0 ? chunk.slice(nl + 1, metaIdx) : chunk.slice(nl + 1);
    const metaText = metaIdx >= 0 ? chunk.slice(metaIdx + 7) : "";
    const g = guestFromStats(hostId, uuid, parseDomstats(statsText), parseMetadata(metaText));
    if (!g.template) guests.push(g);
  }
  return guests;
}

export async function listHostGuests(host) {
  const { stdout } = await exec(host, ["sh", "-c", INVENTORY_SCRIPT, "sh", host.libvirtUri, META_NS], { timeoutMs: 60_000 });
  return parseInventory(host.id, stdout);
}

/** All guests on all enabled hosts (an unreachable host is skipped and logged). */
export async function listAllVms() {
  const results = await Promise.all(enabledKvmHosts().map((h) => listHostGuests(h).catch((err) => {
    console.warn(`[kvm] inventory of ${h.name} failed: ${err.message}`);
    return [];
  })));
  return results.flat();
}

export async function listAllContainers() {
  return [];
}

// --- templates & clone ---------------------------------------------------------

/** qcow2/raw volumes in the host's template pool. */
export async function listTemplateVolumes(host) {
  const { stdout } = await virsh(host, ["vol-list", "--pool", host.templatePool, "--details"]);
  const vols = [];
  for (const line of stdout.split("\n")) {
    const cols = line.trim().split(/\s{2,}/);
    if (cols.length < 4 || cols[0] === "Name" || /^-+$/.test(cols[0])) continue;
    const [name, path, type, capacity] = cols;
    if (type !== "file" || !/\.(qcow2|img|raw)$/i.test(name) || /-seed\.iso$/.test(name)) continue;
    vols.push({ name, path, capacity });
  }
  return vols;
}

function sanitizeDomName(hostname) {
  return String(hostname || "guest").toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "guest";
}

/** Proxmox-contract name: the next id for a guest cloned from templateVmid. */
export async function getNextVmid({ templateVmid } = {}) {
  const { hostId } = parseKvmTemplateRef(templateVmid);
  assertPlaceable(hostOrThrow(hostId));
  return kvmRef(hostId, crypto.randomUUID());
}

export async function cloneVm({ templateVmid, newVmid, hostname }) {
  const tpl = parseKvmTemplateRef(templateVmid);
  const { host, uuid } = ctx(newVmid);
  if (tpl.hostId !== host.id) throw new Error("A KVM guest must be created on the host that holds its template");

  const { stdout: basePathOut } = await virsh(host, ["vol-path", "--pool", host.templatePool, tpl.volume]);
  const basePath = basePathOut.trim();
  const { stdout: infoJson } = await exec(host, ["qemu-img", "info", "-U", "--output=json", basePath]);
  const info = JSON.parse(infoJson);
  const format = info.format === "raw" ? "raw" : "qcow2";
  const size = Number(info["virtual-size"]) || 10 * 1024 ** 3;

  let name = sanitizeDomName(hostname);
  const taken = await virsh(host, ["dominfo", name], { check: false });
  if (taken.code === 0) name = `${name}-${uuid.slice(0, 6)}`;

  const volume = `${name}-${uuid.slice(0, 8)}.qcow2`;
  await virsh(host, ["vol-create", host.storagePool, "/dev/stdin"], {
    input: buildVolumeXml({ name: volume, capacityBytes: size, backingPath: basePath, backingFormat: format }),
  });
  const { stdout: diskPathOut } = await virsh(host, ["vol-path", "--pool", host.storagePool, volume]);

  const { code: hasKvm } = await exec(host, ["test", "-e", "/dev/kvm"], { check: false });
  const xml = buildDomainXml({
    name,
    uuid,
    title: hostname,
    cpu: 1,
    memoryMB: 1024,
    diskPath: diskPathOut.trim(),
    network: host.network,
    accel: hasKvm === 0 ? "kvm" : "qemu",
    meta: { hostname, ostype: "l26", template_src: tpl.volume },
  });
  try {
    await virsh(host, ["define", "/dev/stdin"], { input: xml });
  } catch (err) {
    await virsh(host, ["vol-delete", "--pool", host.storagePool, volume], { check: false }).catch(() => {});
    throw err;
  }
  return { upid: null };
}

/** Clones are copy-on-write overlays: nothing to wait for. */
export async function waitForUnlock() {
  return true;
}

// --- sizing ---------------------------------------------------------------------

/** The OS disk (vda) in domstats output: index, capacity and path. */
export function osDisk(stats) {
  const count = Number(stats["block.count"] || 0);
  let idx = 0;
  for (let i = 0; i < count; i += 1) {
    if (stats[`block.${i}.name`] === "vda") { idx = i; break; }
  }
  return { capacity: Number(stats[`block.${idx}.capacity`] || 0), path: stats[`block.${idx}.path`] || null };
}

export async function getDiskSizeGB({ vmid }) {
  const { host, uuid } = ctx(vmid);
  const { stats } = await domStats(host, uuid);
  const { capacity } = osDisk(stats);
  return capacity ? Math.round(capacity / 1024 ** 3) : null;
}

export async function editVm({ vmid, cores, memory, diskGB }) {
  const { host, uuid } = ctx(vmid);
  const { stats } = await domStats(host, uuid);
  if (cores != null) {
    const n = Math.max(1, Math.floor(Number(cores)));
    const curMax = Number(stats["vcpu.maximum"] || 0);
    const steps = n > curMax
      ? [["setvcpus", uuid, String(n), "--maximum", "--config"], ["setvcpus", uuid, String(n), "--config"]]
      : [["setvcpus", uuid, String(n), "--config"], ["setvcpus", uuid, String(n), "--maximum", "--config"]];
    for (const args of steps) await virsh(host, args);
  }
  if (memory != null) {
    const kib = Math.max(256, Math.floor(Number(memory))) * 1024;
    const curMax = Number(stats["balloon.maximum"] || 0);
    const steps = kib > curMax
      ? [["setmaxmem", uuid, String(kib), "--config"], ["setmem", uuid, String(kib), "--config"]]
      : [["setmem", uuid, String(kib), "--config"], ["setmaxmem", uuid, String(kib), "--config"]];
    for (const args of steps) await virsh(host, args);
  }
  if (diskGB != null) {
    const want = Math.floor(Number(diskGB));
    const { capacity: cap, path } = osDisk(stats);
    if (!path) throw new Error("Could not find the guest's OS disk");
    if (want * 1024 ** 3 < cap) throw new Error("Disks can only grow");
    if (want * 1024 ** 3 > cap) {
      try {
        if (stateName(stats["state.state"]) === "running") await virsh(host, ["blockresize", uuid, path, `${want}G`]);
        else {
          await virsh(host, ["vol-resize", path, `${want}G`]).catch(async (err) => {
            // qemu-img refuses to resize some disks with backup bitmaps.
            if (!/bitmap/i.test(err.message)) throw err;
            await dropCheckpoints(host, uuid);
            await virsh(host, ["vol-resize", path, `${want}G`]);
          });
        }
      } catch (err) {
        // Disks created before compat 1.1 was pinned are qcow2 v2.
        if (/v2 image which has snapshots/i.test(err.message)) {
          err.userMessage = "This guest's disk cannot grow while it has snapshots. Delete its snapshots, then resize.";
          err.message = err.userMessage;
        }
        throw err;
      }
    }
  }
}

/** Proxmox-contract alias used by the simple single-VM flow. */
export async function configureVm({ vmid, cores, memory, diskResizeGB }) {
  await editVm({ vmid, cores, memory, diskGB: diskResizeGB || undefined });
}

export async function attachDisk({ vmid, sizeGB }) {
  const { host, uuid } = ctx(vmid);
  const parsed = await domStats(host, uuid);
  const used = new Set();
  const count = Number(parsed.stats["block.count"] || 0);
  for (let i = 0; i < count; i += 1) used.add(parsed.stats[`block.${i}.name`]);
  const target = ["vdb", "vdc", "vdd", "vde", "vdf", "vdg", "vdh"].find((t) => !used.has(t));
  if (!target) throw new Error("No free virtio disk slot");
  const volume = `${parsed.name}-${uuid.slice(0, 8)}-${target}.qcow2`;
  await virsh(host, ["vol-create", host.storagePool, "/dev/stdin"], {
    input: buildVolumeXml({ name: volume, capacityBytes: Math.floor(Number(sizeGB)) * 1024 ** 3 }),
  });
  const { stdout: p } = await virsh(host, ["vol-path", "--pool", host.storagePool, volume]);
  const running = stateName(parsed.stats["state.state"]) === "running";
  await virsh(host, [
    "attach-disk", uuid, p.trim(), target,
    "--driver", "qemu", "--subdriver", "qcow2", "--targetbus", "virtio",
    running ? "--persistent" : "--config",
  ]);
}

// --- network & cloud-init ---------------------------------------------------------

/** The NIC is part of the domain definition (host default network). */
export async function setVmNetwork() {
  return true;
}

// Cloud-config documents waiting to be attached: the provisioner uploads a
// "snippet" and then points the guest at it (setCicustom), as on Proxmox.
const pendingSnippets = new Map();

export async function storageSupportsSnippets() {
  return true;
}

export async function uploadSnippet({ filename, content }) {
  pendingSnippets.set(String(filename), String(content));
}

export async function readSnippetContent() {
  return "";
}

export async function deleteSnippet({ filename }) {
  pendingSnippets.delete(String(filename));
}

async function attachSeed(host, uuid, userData) {
  const meta = await readMeta(host, uuid);
  const { name } = await domStats(host, uuid);
  const volume = `${name}-${uuid.slice(0, 8)}-seed.iso`;
  const seedPath = await uploadSeed(host, {
    pool: host.storagePool,
    volume,
    userData: ensureGuestAgent(userData),
    metaData: metaData({ instanceId: uuid, hostname: meta.hostname || name }),
    virsh,
  });
  if (!meta.seed) {
    // A read-only virtio disk, not a SATA cdrom: the slim "-kvm" kernels in
    // Ubuntu's minimal cloud images have no AHCI driver, so cloud-init would
    // never see a SATA seed. Every cloud image has virtio-blk.
    await virsh(host, [
      "attach-disk", uuid, seedPath, SEED_TARGET,
      "--driver", "qemu", "--subdriver", "raw", "--targetbus", "virtio", "--mode", "readonly", "--config",
    ]);
  }
  await writeMeta(host, uuid, { seed: volume });
}

export async function setCicustom({ vmid, file }) {
  const { host, uuid } = ctx(vmid);
  const content = pendingSnippets.get(String(file));
  if (content == null) throw new Error(`cloud-init document ${file} was not prepared`);
  await attachSeed(host, uuid, content);
}

export async function setCloudInit({ vmid, hostname }) {
  const { host, uuid } = ctx(vmid);
  await attachSeed(host, uuid, minimalUserData({ hostname }));
}

export async function setAnsibleBootstrapCi({ vmid, hostname, serviceUser, servicePassword, sshPublicKeys = [], clearCicustom = true }) {
  const { host, uuid } = ctx(vmid);
  const meta = await readMeta(host, uuid);
  // With a seed already attached this call is only Proxmox's native backup.
  if (meta.seed && clearCicustom === false) return;
  const userData = buildBootstrapUserData({
    hostname,
    serviceUser,
    servicePassword,
    nexusForgePublicKey: sshPublicKeys[0] || "",
    adminPublicKey: sshPublicKeys[1] || "",
  });
  await attachSeed(host, uuid, userData);
}

// --- tags -------------------------------------------------------------------------

export async function getResourceTags({ vmid }) {
  const { host, uuid } = ctx(vmid);
  return (await readMeta(host, uuid)).tags || "";
}

export async function setTags({ vmid, tags = [] }) {
  const { host, uuid } = ctx(vmid);
  await writeMeta(host, uuid, { tags: tags.join(";") });
}

export const setVmTags = setTags;

export async function getResourceOsType({ vmid }) {
  const { host, uuid } = ctx(vmid);
  return (await readMeta(host, uuid)).ostype || "l26";
}

// --- power ------------------------------------------------------------------------

export async function getVmStatus({ vmid }) {
  const { host, uuid } = ctx(vmid);
  const parsed = await domStats(host, uuid);
  const s = parsed.stats;
  return {
    status: stateName(s["state.state"]),
    name: parsed.name,
    cpus: Number(s["vcpu.current"] || 0),
    maxmem: Number(s["balloon.maximum"] || 0) * 1024,
    mem: Number(s["balloon.current"] || 0) * 1024,
  };
}

function ignore(re) {
  return (err) => {
    if (re.test(err.message)) return;
    throw err;
  };
}

export async function startVm({ vmid }) {
  const { host, uuid } = ctx(vmid);
  const meta = await readMeta(host, uuid);
  // Cloud images need a seed to set the hostname and bring up the NIC.
  if (!meta.seed && meta.template_src) {
    await attachSeed(host, uuid, minimalUserData({ hostname: meta.hostname, freshMachineId: !!meta.restored_from }));
  }
  await virsh(host, ["start", uuid]).catch(ignore(/already active|already running/i));
}

export async function stopVm({ vmid }) {
  const { host, uuid } = ctx(vmid);
  await virsh(host, ["destroy", uuid]).catch(ignore(/not running|not active/i));
}

export async function shutdownVm({ vmid }) {
  const { host, uuid } = ctx(vmid);
  await virsh(host, ["shutdown", uuid]).catch(ignore(/not running|not active/i));
}

/** vCPU and memory sizing from domain XML: what a reboot must apply. */
export function sizingOf(xml) {
  const pick = (re) => re.exec(String(xml || ""))?.[0]?.replace(/\s+/g, " ") || "";
  return [pick(/<vcpu\b[^>]*>[^<]*<\/vcpu>/), pick(/<memory\b[^>]*>[^<]*<\/memory>/), pick(/<currentMemory\b[^>]*>[^<]*<\/currentMemory>/)].join("|");
}

async function waitForState(host, uuid, want, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if ((await domState(host, uuid)) === want) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

/**
 * Like Proxmox's reboot: when CPU or memory changes are waiting in the saved
 * definition, shut down and start again so they apply (a libvirt reboot keeps
 * the running QEMU process). Otherwise a normal guest reboot.
 */
export async function rebootVm({ vmid, timeoutMs = 300_000 }) {
  const { host, uuid } = ctx(vmid);
  const [{ stdout: live }, { stdout: saved }] = await Promise.all([
    virsh(host, ["dumpxml", uuid]),
    virsh(host, ["dumpxml", "--inactive", uuid]),
  ]);
  if (sizingOf(live) === sizingOf(saved)) {
    await virsh(host, ["reboot", uuid]);
    return;
  }
  await virsh(host, ["shutdown", uuid]).catch(ignore(/not running|not active/i));
  if (!(await waitForState(host, uuid, "stopped", timeoutMs))) {
    throw Object.assign(new Error("The guest did not shut down in time, so its new size was not applied. Stop it, then start it."), { status: 504 });
  }
  await virsh(host, ["start", uuid]);
}

export async function resetVm({ vmid }) {
  const { host, uuid } = ctx(vmid);
  await virsh(host, ["reset", uuid]);
}

export async function deleteVm({ vmid }) {
  const { host, uuid } = ctx(vmid);
  await virsh(host, ["destroy", uuid]).catch(ignore(/not running|not active/i));
  // Older libvirt lacks --checkpoints-metadata or --nvram: drop what it does not know.
  let flags = ["--remove-all-storage", "--snapshots-metadata", "--checkpoints-metadata", "--nvram"];
  for (;;) {
    try {
      await virsh(host, ["undefine", uuid, ...flags]);
      return;
    } catch (err) {
      const unknown = flags.slice(2).find((f) => err.message.includes(f.slice(2)));
      if (!unknown) throw err;
      flags = flags.filter((f) => f !== unknown);
    }
  }
}

// --- guest agent --------------------------------------------------------------------

export function parseDomifaddr(text) {
  for (const line of String(text || "").split("\n")) {
    const m = /\bipv4\s+(\d+\.\d+\.\d+\.\d+)\/\d+/.exec(line);
    if (m && !m[1].startsWith("127.") && !m[1].startsWith("169.254.")) return m[1];
  }
  return null;
}

export async function getGuestAgentIp({ vmid }) {
  const { host, uuid } = ctx(vmid);
  for (const source of ["agent", "lease"]) {
    const { stdout, code } = await virsh(host, ["domifaddr", uuid, "--source", source], { check: false });
    const ip = code === 0 ? parseDomifaddr(stdout) : null;
    if (ip) return ip;
  }
  return null;
}

// --- snapshots ------------------------------------------------------------------------

export function parseSnapshotList(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    const cols = line.trim().split(/\s{2,}/);
    if (cols.length < 3 || cols[0] === "Name" || /^-+$/.test(cols[0])) continue;
    const [name, created, , parent] = cols;
    const t = Date.parse(created.replace(" ", "T").replace(" ", ""));
    out.push({ name, snaptime: Number.isFinite(t) ? Math.floor(t / 1000) : null, description: "", parent: parent || null });
  }
  return out;
}

export async function listSnapshots({ vmid }) {
  const { host, uuid } = ctx(vmid);
  const { stdout } = await virsh(host, ["snapshot-list", uuid, "--parent"]);
  const snaps = parseSnapshotList(stdout);
  await Promise.all(snaps.map(async (s) => {
    const { stdout: xml, code } = await virsh(host, ["snapshot-dumpxml", uuid, s.name], { check: false });
    if (code !== 0) return;
    const d = /<description>([\s\S]*?)<\/description>/.exec(xml);
    if (d) s.description = d[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    s.vmstate = /<state>running<\/state>/.test(xml) ? 1 : 0;
  }));
  return snaps;
}

export async function createSnapshot({ vmid, snapname, description }) {
  const { host, uuid } = ctx(vmid);
  const args = ["snapshot-create-as", uuid, snapname, "--atomic"];
  if (description) args.push("--description", String(description).slice(0, 500));
  await virsh(host, args, { timeoutMs: 600_000 });
}

export async function rollbackSnapshot({ vmid, snapname }) {
  const { host, uuid } = ctx(vmid);
  // QEMU refuses to load an internal snapshot while the disk has backup bitmaps
  // ("Device has active dirty bitmaps") and the guest is left shut off.
  // Check the snapshot first, so a bad name does not cost the backup chain.
  await virsh(host, ["snapshot-info", uuid, snapname]);
  await dropCheckpoints(host, uuid);
  await virsh(host, ["snapshot-revert", uuid, snapname], { timeoutMs: 600_000 });
}

export async function deleteSnapshot({ vmid, snapname }) {
  const { host, uuid } = ctx(vmid);
  await virsh(host, ["snapshot-delete", uuid, snapname], { timeoutMs: 600_000 });
}

// --- console ------------------------------------------------------------------------

/** VNC TCP port on the host (graphics listen on 127.0.0.1 only). */
export async function vncPort({ vmid }) {
  const { host, uuid } = ctx(vmid);
  const { stdout } = await virsh(host, ["vncdisplay", uuid]);
  const m = /:(\d+)\s*$/.exec(stdout.trim());
  if (!m) throw new Error("The guest has no VNC display (is it running?)");
  return { host, port: 5900 + Number(m[1]) };
}

// --- host-level ------------------------------------------------------------------------

export async function testConnection(host) {
  const { stdout: version } = await virsh(host, ["version", "--daemon"]);
  const { stdout: hostname } = await exec(host, ["hostname"]);
  const lib = /Using library:\s*libvirt\s*([\d.]+)/i.exec(version)?.[1] || null;
  const hv = /Running hypervisor:\s*(.+)/i.exec(version)?.[1]?.trim() || null;
  return { hostname: hostname.trim(), libvirt: lib, hypervisor: hv };
}

export function parseNodeinfo(text) {
  const get = (label) => new RegExp(`^${label}:\\s*(.+)$`, "mi").exec(text)?.[1]?.trim();
  return {
    cpuModel: get("CPU model") || null,
    cpus: Number(get("CPU\\(s\\)")) || null,
    memoryKiB: Number(String(get("Memory size") || "").replace(/\D/g, "")) || null,
  };
}

export async function hostStats(host) {
  const [{ stdout: ni }, { stdout: mem }, { stdout: pool }] = await Promise.all([
    virsh(host, ["nodeinfo"]),
    virsh(host, ["nodememstats"]),
    virsh(host, ["pool-info", host.storagePool, "--bytes"], { check: false }),
  ]);
  const node = parseNodeinfo(ni);
  const memVal = (k) => Number(new RegExp(`^${k}\\s*:\\s*(\\d+)`, "mi").exec(mem)?.[1] || 0) * 1024;
  const poolVal = (k) => Number(new RegExp(`^${k}:\\s*(\\d+)`, "mi").exec(pool)?.[1] || 0);
  const memTotal = memVal("total");
  const memFree = memVal("free") + memVal("buffers") + memVal("cached");
  return {
    cpus: node.cpus,
    cpuModel: node.cpuModel,
    memory: { total: memTotal, used: memTotal ? memTotal - memFree : null },
    storage: { pool: host.storagePool, total: poolVal("Capacity"), used: poolVal("Allocation"), avail: poolVal("Available") },
  };
}

export async function listPools(host) {
  const { stdout } = await virsh(host, ["pool-list", "--all", "--details"]);
  return stdout.split("\n").map((l) => l.trim().split(/\s{2,}/)).filter((c) => c.length >= 3 && c[0] !== "Name" && !/^-+$/.test(c[0]))
    .map(([name, state, autostart]) => ({ name, state, autostart }));
}

export async function listNetworks(host) {
  const { stdout } = await virsh(host, ["net-list", "--all"]);
  return stdout.split("\n").map((l) => l.trim().split(/\s{2,}/)).filter((c) => c.length >= 2 && c[0] !== "Name" && !/^-+$/.test(c[0]))
    .map(([name, state, autostart]) => ({ name, state, autostart }));
}

// Pre-flight checklist. Constant script; $1 uri, $2 storage pool, $3 template
// pool, $4 network (all validated against LIBVIRT_NAME_RE when saved).
const HOST_CHECK_SCRIPT = String.raw`
uri="$1"; sp="$2"; tp="$3"; net="$4"; bd="$5"
ok() { echo "CHECK|$1|ok|$2"; }; warn() { echo "CHECK|$1|warn|$2"; }; fail() { echo "CHECK|$1|fail|$2"; }
if command -v virsh >/dev/null 2>&1; then
  v=$(virsh -q -c "$uri" version --daemon 2>&1) && ok libvirt "$(echo "$v" | grep -i 'library' | head -1)" || fail libvirt "virsh cannot reach $uri: $(echo "$v" | tail -1)"
else fail libvirt "virsh not installed (apt install libvirt-daemon-system libvirt-clients)"; fi
[ "$(uname -m)" = x86_64 ] && ok arch "x86_64" || fail arch "$(uname -m): only x86_64 hosts are supported for now"
[ -e /dev/kvm ] && ok kvm "/dev/kvm present (hardware acceleration)" || warn kvm "/dev/kvm missing: guests run under TCG emulation (slow). Enable VT-x/AMD-V in firmware."
command -v qemu-img >/dev/null 2>&1 && ok qemu-img "$(qemu-img --version | head -1)" || fail qemu-img "qemu-img not installed (apt install qemu-utils)"
if command -v cloud-localds >/dev/null 2>&1 || command -v genisoimage >/dev/null 2>&1 || command -v xorriso >/dev/null 2>&1; then ok seed-tool "cloud-init seed ISO tool present"
else warn seed-tool "no cloud-localds/genisoimage/xorriso on the host; Nexus Forge builds seeds itself when its image has xorriso"; fi
s=$(virsh -q -c "$uri" pool-info "$sp" 2>&1) && (echo "$s" | grep -q 'State:.*running' && ok storage-pool "pool $sp is running" || warn storage-pool "pool $sp is not running (virsh pool-start $sp)") || fail storage-pool "pool $sp not found"
if [ "$tp" != "$sp" ]; then t=$(virsh -q -c "$uri" pool-info "$tp" 2>&1) && ok template-pool "pool $tp found" || fail template-pool "pool $tp not found"; fi
case "$net" in
  bridge:*) b=$(printf %s "$net" | sed 's/^bridge://'); [ -d "/sys/class/net/$b/bridge" ] && ok network "bridge $b present" || fail network "bridge $b not found";;
  *) n=$(virsh -q -c "$uri" net-info "$net" 2>&1) && (echo "$n" | grep -q 'Active:.*yes' && ok network "network $net is active" || warn network "network $net is inactive (virsh net-start $net)") || fail network "network $net not found";;
esac
if [ -z "$bd" ]; then warn backup-dir "no backup directory set: KVM backups are off for this host"
elif [ -d "$bd" ] && [ -w "$bd" ]; then ok backup-dir "$bd writable, $(df -h "$bd" 2>/dev/null | awk 'NR==2{print $4}') free"
elif [ -d "$bd" ]; then fail backup-dir "$bd is not writable by $(id -un)"
else warn backup-dir "$bd does not exist yet (created on the first backup)"; fi
if command -v guestfish >/dev/null 2>&1 && [ -e /dev/fuse ]; then
  k=$(ls /boot/vmlinuz* 2>/dev/null | head -1)
  [ -n "$k" ] && [ -r "$k" ] && ok file-restore "libguestfs present: files can be browsed and downloaded from backups" || warn file-restore "guestfish is installed but no readable kernel in /boot for its appliance; file-level restore will fail (run libguestfs-test-tool)"
else warn file-restore "file-level restore needs libguestfs and FUSE: apt install libguestfs-tools (or dnf install guestfs-tools)"; fi
virsh -c "$uri" backup-begin --help >/dev/null 2>&1 && ok live-backup "virsh backup-begin available (live backups without downtime)" || warn live-backup "this libvirt has no backup-begin: running guests are backed up in suspend mode"
id -nG 2>/dev/null | grep -qw libvirt && ok permissions "$(id -un) is in the libvirt group" || { [ "$(id -u)" = 0 ] && ok permissions "connected as root" || warn permissions "$(id -un) is not in the libvirt group"; }
`;

export async function hostCheck(host) {
  const { stdout } = await exec(host, ["sh", "-c", HOST_CHECK_SCRIPT, "sh", host.libvirtUri, host.storagePool, host.templatePool, host.network, host.backupDir || ""], { check: false, timeoutMs: 60_000 });
  return stdout.split("\n").filter((l) => l.startsWith("CHECK|")).map((l) => {
    const [, id, status, ...rest] = l.split("|");
    return { id, status, detail: rest.join("|") };
  });
}

// --- containers: not on KVM -------------------------------------------------------------

export async function cloneContainer() { throw unsupported("Containers"); }
export async function configureContainer() { throw unsupported("Containers"); }
export async function startContainer() { throw unsupported("Containers"); }
export async function stopContainer() { throw unsupported("Containers"); }
export async function shutdownContainer() { throw unsupported("Containers"); }
export async function rebootContainer() { throw unsupported("Containers"); }
export async function deleteContainer() { throw unsupported("Containers"); }
export async function editContainer() { throw unsupported("Containers"); }
export async function getContainerIp() { return null; }

// --- internals shared with kvmBackup.js ---------------------------------------------------

export {
  dropCheckpoints,
  deleteCheckpoint,
  ctx as kvmContext,
  hostOrThrow as kvmHostOrThrow,
  readMeta,
  writeMeta,
  domState,
  domStats,
  sanitizeDomName,
  waitForState,
  ignore as ignoreError,
  SEED_TARGETS,
};
