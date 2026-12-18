import { exec, writeFile, forwardUnixSocket } from "./sshExec.js";
import { getKvmHost } from "./kvmHostStore.js";
import { getBackupTarget } from "../../services/backupTargetStore.js";
import { buildVolumeXml, xmlEscape } from "./domainXml.js";
import {
  virsh, kvmContext, readMeta, domState, waitForState, parseNameList, dropCheckpoints, startVm,
} from "./kvmDriver.js";
import { kvmRef } from "../refs.js";
import { claimGuest, releaseGuest, moveBackupSets } from "./kvmBackup.js";

// Moving a guest from one KVM host to another (roadmap Phase 3).
//
// The hosts never get credentials for each other. Nexus Forge already holds an
// SSH connection to each, so it tunnels what has to cross between them:
//
//   live     The source libvirtd migrates the running guest peer-to-peer. Its
//            control connection to the target libvirtd goes through a unix
//            socket on the source that Nexus Forge forwards to the target's
//            libvirt socket. Memory and disks go straight from QEMU to QEMU
//            (libvirt's migration ports, 49152-49215), so the hosts must reach
//            each other on those. No downtime.
//   offline  The guest is (or is shut down to be) stopped. Each disk is copied
//            with qemu-img into a qemu-nbd export of a fresh volume on the
//            target, through the same kind of tunnel, so it works even when
//            the hosts cannot reach each other. Linked clones are flattened;
//            zero clusters are not sent.
//
// The guest keeps its UUID, name, MAC address and metadata. Its resource id
// changes (kvm:<host>:<uuid>), so the caller moves ownership, expiry and the
// backup schedule. Backup sets move along when both hosts have a backup dir.

const LONG = 12 * 60 * 60 * 1000;
const STALL_MS = 5 * 60 * 1000; // a live migration that moves no data for this long is aborted
const FILE_DISK_DEVICES = new Set(["disk", "cdrom"]);

function fail(message, status = 409) {
  return Object.assign(new Error(message), { status });
}

const attr = (tag, name) => {
  const m = new RegExp(`\\b${name}=(['"])(.*?)\\1`).exec(tag);
  return m ? m[2] : null;
};

const unescapeXml = (s) => String(s ?? "")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Disks of a domain XML: [{ type, device, target, source, format, readonly }]. */
export function parseDomainDisks(xml) {
  const out = [];
  for (const m of String(xml || "").matchAll(/<disk\b([^>]*)>([\s\S]*?)<\/disk>/g)) {
    const [, open, body] = m;
    const source = /<source\b[^>]*>/.exec(body)?.[0] || "";
    const driver = /<driver\b[^>]*>/.exec(body)?.[0] || "";
    const target = /<target\b[^>]*>/.exec(body)?.[0] || "";
    out.push({
      type: attr(open, "type") || "file",
      device: attr(open, "device") || "disk",
      target: attr(target, "dev"),
      source: unescapeXml(attr(source, "file") ?? attr(source, "dev") ?? attr(source, "name") ?? ""),
      format: attr(driver, "type") || "raw",
      readonly: /<readonly\s*\/>/.test(body),
    });
  }
  return out;
}

function interfaceXml(network) {
  const net = String(network || "default");
  return net.startsWith("bridge:")
    ? { type: "bridge", source: `<source bridge="${xmlEscape(net.slice(7))}"/>` }
    : { type: "network", source: `<source network="${xmlEscape(net)}"/>` };
}

/**
 * The domain XML for the target host: disk paths in its pool, NICs on its
 * network (MAC, model and PCI address kept), its emulator, and optionally the
 * domain type ("qemu" on a host without /dev/kvm).
 */
export function rewriteDomainXml(xml, { sources = {}, network = null, emulator = null, domainType = null } = {}) {
  let out = String(xml);
  out = out.replace(/<disk\b([^>]*)>([\s\S]*?)<\/disk>/g, (whole, open, body) => {
    const dev = attr(/<target\b[^>]*>/.exec(body)?.[0] || "", "dev");
    if (!dev || !sources[dev]) return whole;
    const next = body.replace(/<source\b([^>]*?)\bfile=(['"]).*?\2([^>]*)>/, (_s, a, _q, b) => `<source${a}file="${xmlEscape(sources[dev])}"${b}>`);
    return `<disk${open}>${next}</disk>`;
  });
  if (network) {
    const nic = interfaceXml(network);
    out = out.replace(/<interface\b([^>]*)>([\s\S]*?)<\/interface>/g, (whole, open, body) => {
      const type = attr(open, "type");
      if (type !== "network" && type !== "bridge") return whole;
      const nextOpen = open.replace(/\btype=(['"])[^'"]*\1/, `type="${nic.type}"`);
      // Drop host-specific runtime parts: the tap device name and the port id.
      const nextBody = body
        .replace(/<source\b[^>]*\/>|<source\b[^>]*>[\s\S]*?<\/source>/, nic.source)
        .replace(/\s*<target\b[^>]*\/>/, "");
      return `<interface${nextOpen}>${nextBody}</interface>`;
    });
  }
  if (emulator) out = out.replace(/<emulator>[^<]*<\/emulator>/, `<emulator>${xmlEscape(emulator)}</emulator>`);
  if (domainType) out = out.replace(/<domain\b([^>]*?)\btype=(['"])[a-z]+\2/, `<domain$1type="${domainType}"`);
  return out;
}

/** "Data processed: 1.5 GiB" / "Data total: 4 GiB" from `virsh domjobinfo`. */
export function parseJobProgress(text) {
  const units = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };
  const val = (label) => {
    const m = new RegExp(`^${label}:\\s+([\\d.]+)\\s*(B|KiB|MiB|GiB|TiB)`, "mi").exec(String(text || ""));
    return m ? Math.round(Number(m[1]) * units[m[2]]) : null;
  };
  return { processed: val("Data processed"), total: val("Data total"), remaining: val("Data remaining") };
}

const LOCAL_URI_RE = /^qemu:\/\/\/(system|session)$/;

// Finds the target's libvirt socket (starting a session daemon if needed).
const SOCKET_SCRIPT = [
  'uri="$1"',
  'virsh -c "$uri" version >/dev/null 2>&1 || exit 3',
  'case "$uri" in */session) d="${XDG_RUNTIME_DIR:-$HOME/.cache}/libvirt" ;; *) d=/var/run/libvirt ;; esac',
  'for s in virtqemud-sock libvirt-sock; do if [ -S "$d/$s" ]; then echo "$d/$s"; exit 0; fi; done',
  "exit 4",
].join("\n");

async function libvirtSocket(host) {
  const { stdout, code } = await exec(host, ["sh", "-c", SOCKET_SCRIPT, "sh", host.libvirtUri || "qemu:///system"], { check: false });
  if (code !== 0 || !stdout.trim().startsWith("/")) throw fail(`Cannot find the libvirt socket on ${host.name}`, 502);
  return stdout.trim();
}

async function privateDir(host) {
  const { stdout } = await exec(host, ["mktemp", "-d", "/tmp/nexus-forge-mig.XXXXXXXX"]);
  return stdout.trim();
}

async function poolPath(host) {
  const { stdout } = await virsh(host, ["pool-dumpxml", host.storagePool]);
  const m = /<target>[\s\S]*?<path>([^<]+)<\/path>/.exec(stdout);
  if (!m) throw fail(`Storage pool "${host.storagePool}" on ${host.name} has no target path`, 409);
  return unescapeXml(m[1]).replace(/\/+$/, "");
}

async function poolAvailable(host) {
  const { stdout } = await virsh(host, ["pool-info", "--bytes", host.storagePool], { check: false });
  const m = /^Available:\s+(\d+)/m.exec(stdout);
  return m ? Number(m[1]) : null;
}

async function emulatorOf(host) {
  const { stdout } = await virsh(host, ["domcapabilities"], { check: false });
  return /<path>([^<]+)<\/path>/.exec(stdout)?.[1] || null;
}

async function hasKvm(host) {
  return (await exec(host, ["test", "-e", "/dev/kvm"], { check: false })).code === 0;
}

async function imageInfo(host, file) {
  const { stdout } = await exec(host, ["qemu-img", "info", "-U", "--output=json", file]);
  const j = JSON.parse(stdout);
  return { format: j.format, virtualSize: Number(j["virtual-size"]) || 0, actualSize: Number(j["actual-size"]) || 0 };
}

function hostOf(id, label) {
  const host = getKvmHost(String(id || ""));
  if (!host) throw fail(`${label} KVM host not found`, 404);
  if (!host.enabled) throw fail(`KVM host "${host.name}" is disabled`);
  return host;
}

const uriHost = (address) => (String(address).includes(":") ? `[${address}]` : String(address));

/**
 * Everything a migration needs, and what stands in its way. Shared by the
 * pre-check the UI shows and by the migration itself.
 */
async function inspect(vmid, targetHostId, mode) {
  const { host: src, uuid } = kvmContext(vmid);
  const dst = hostOf(targetHostId, "Target");
  const blockers = [];
  const warnings = [];
  if (dst.id === src.id) blockers.push("The guest is already on this host.");
  if (dst.maintenance) blockers.push(`${dst.name} is in maintenance mode and takes no guests.`);
  for (const h of [src, dst]) {
    if (!LOCAL_URI_RE.test(h.libvirtUri || "qemu:///system")) blockers.push(`${h.name} uses libvirt URI ${h.libvirtUri}; migration needs qemu:///system or qemu:///session.`);
  }
  const state = await domState(src, uuid);
  const effective = mode || (state === "running" ? "live" : "offline");
  if (effective === "live" && state !== "running") blockers.push("Live migration needs a running guest; use offline.");
  if (state === "paused") blockers.push("The guest is paused. Resume or stop it first.");

  const meta = await readMeta(src, uuid);
  if (meta.template === "1") blockers.push("Templates cannot be migrated.");
  const { stdout: xml } = await virsh(src, ["dumpxml", "--migratable", ...(state === "running" ? [] : ["--inactive"]), uuid]);
  const name = /<name>([^<]+)<\/name>/.exec(xml)?.[1] || uuid;
  if (/<nvram\b|<loader\b[^>]*type=['"]pflash/.test(xml)) blockers.push("UEFI guests cannot be migrated yet.");
  const disks = [];
  for (const d of parseDomainDisks(xml)) {
    if (!FILE_DISK_DEVICES.has(d.device)) continue;
    if (!d.source) continue; // empty CD-ROM drive
    if (d.type !== "file") {
      blockers.push(`Disk ${d.target} is a ${d.type} disk; only file-backed disks can be migrated.`);
      continue;
    }
    if (d.device === "cdrom") {
      blockers.push(`Eject the CD-ROM in ${d.target} first.`);
      continue;
    }
    disks.push(d);
  }
  const { stdout: snaps } = await virsh(src, ["snapshot-list", uuid, "--name"], { check: false });
  const snapshots = parseNameList(snaps);
  if (snapshots.length) blockers.push(`Delete the guest's ${snapshots.length} snapshot(s) first: they cannot be moved.`);
  const { stdout: cps } = await virsh(src, ["checkpoint-list", uuid, "--name"], { check: false });
  if (parseNameList(cps).length) warnings.push("The next backup after the move is a full one (incremental tracking starts over).");

  // The target side.
  const [dstPath, available, dstHasKvm, srcHasKvm, dstEmulator] = await Promise.all([
    poolPath(dst).catch((e) => { blockers.push(e.message); return null; }),
    poolAvailable(dst).catch(() => null),
    hasKvm(dst),
    hasKvm(src),
    emulatorOf(dst),
  ]);
  if (!dstEmulator) blockers.push(`Cannot read the QEMU emulator on ${dst.name} (virsh domcapabilities).`);
  const domainType = /<domain\b[^>]*type=['"]kvm['"]/.test(xml) ? "kvm" : "qemu";
  if (domainType === "kvm" && !dstHasKvm) {
    if (effective === "live") blockers.push(`${dst.name} has no /dev/kvm, so a KVM guest cannot move there live. Use offline: it will run emulated (slow).`);
    else warnings.push(`${dst.name} has no /dev/kvm: the guest will run emulated (slow).`);
  }
  if (domainType === "qemu" && dstHasKvm && srcHasKvm === false) {
    warnings.push(`The guest runs emulated now; on ${dst.name} it keeps doing so until it is redefined.`);
  }
  const { code: sameUuid } = await virsh(dst, ["dominfo", uuid], { check: false });
  if (sameUuid === 0) blockers.push(`${dst.name} already has a guest with this UUID.`);
  const { code: sameName } = await virsh(dst, ["dominfo", name], { check: false });
  if (sameName === 0 && sameUuid !== 0) blockers.push(`${dst.name} already has a guest named "${name}".`);

  let totalBytes = 0;
  let neededBytes = 0;
  const plan = [];
  for (const d of disks) {
    const info = await imageInfo(src, d.source).catch(() => null);
    if (!info) {
      blockers.push(`Cannot read disk ${d.target} (${d.source}).`);
      continue;
    }
    const file = d.source.split("/").pop();
    const to = dstPath ? `${dstPath}/${file}` : null;
    if (to) {
      const { code } = await exec(dst, ["test", "-e", to], { check: false });
      if (code === 0) blockers.push(`${dst.name} already has a file ${to}.`);
    }
    // The copy keeps the image format, so the domain XML stays valid.
    if (info.format !== "qcow2" && info.format !== "raw") {
      blockers.push(`Disk ${d.target} is a ${info.format} image; only qcow2 and raw can be migrated.`);
      continue;
    }
    plan.push({ ...d, to, volume: file, format: info.format, virtualSize: info.virtualSize, actualSize: info.actualSize });
    totalBytes += info.virtualSize;
    neededBytes += info.actualSize;
  }
  if (available != null && neededBytes > available) {
    blockers.push(`${dst.name} pool "${dst.storagePool}" has ${Math.round(available / 2 ** 30)} GiB free; the disks use ${Math.round(neededBytes / 2 ** 30)} GiB.`);
  } else if (available != null && totalBytes > available) {
    warnings.push(`The disks can grow to ${Math.round(totalBytes / 2 ** 30)} GiB; ${dst.name} pool "${dst.storagePool}" has ${Math.round(available / 2 ** 30)} GiB free.`);
  }
  if (effective === "live") {
    warnings.push(`During a live migration the hosts talk directly: ${src.name} must reach ${dst.address} on TCP 49152-49215.`);
  }
  if (src.backupDir && !dst.backupDir) warnings.push(`${dst.name} has no backup directory: the guest's backups stay on ${src.name}, and its schedule pauses until one is set.`);
  if ((src.offsiteTargetId || "") !== (dst.offsiteTargetId || "")) {
    const target = (h) => getBackupTarget(h.offsiteTargetId)?.name;
    warnings.push(target(dst)
      ? `From now on its backups are copied off-site to "${target(dst)}" (${dst.name}'s target)${target(src) ? `; copies already in "${target(src)}" stay there` : ""}.`
      : `${dst.name} copies no backups off-site${target(src) ? `; copies already in "${target(src)}" stay there` : ""}.`);
  }
  return {
    src, dst, uuid, name, state, mode: effective, xml, disks: plan, snapshots, domainType,
    dstHasKvm, dstEmulator, blockers, warnings, totalBytes, neededBytes, available,
  };
}

/** Pre-check for the UI: no changes. */
export async function checkMigration({ vmid, targetHostId, mode = null }) {
  const p = await inspect(vmid, targetHostId, mode);
  return {
    name: p.name,
    state: p.state,
    mode: p.mode,
    from: { id: p.src.id, name: p.src.name },
    to: { id: p.dst.id, name: p.dst.name },
    disks: p.disks.map((d) => ({ target: d.target, file: d.volume, format: d.format, virtualSize: d.virtualSize, actualSize: d.actualSize, readonly: d.readonly })),
    totalBytes: p.totalBytes,
    neededBytes: p.neededBytes,
    available: p.available,
    blockers: p.blockers,
    warnings: p.warnings,
  };
}

async function createVolumes(dst, disks) {
  const created = [];
  try {
    for (const d of disks) {
      await virsh(dst, ["vol-create", dst.storagePool, "/dev/stdin"], {
        input: buildVolumeXml({ name: d.volume, capacityBytes: d.virtualSize, format: d.format }),
      });
      const { stdout } = await virsh(dst, ["vol-path", "--pool", dst.storagePool, d.volume]);
      d.to = stdout.trim();
      created.push(d.to);
    }
  } catch (err) {
    await deleteVolumes(dst, created);
    throw err;
  }
  return created;
}

async function deleteVolumes(host, paths) {
  for (const p of paths) {
    const { code } = await virsh(host, ["vol-delete", p], { check: false });
    if (code !== 0) await exec(host, ["rm", "-f", "--", p], { check: false }).catch(() => {});
  }
}

/**
 * Copy one disk image into a (new, all-zero) volume on the other host: a
 * qemu-nbd export on the target, reached through a forwarded unix socket.
 */
async function copyDisk(src, dst, disk, entry) {
  const [srcDir, dstDir] = await Promise.all([privateDir(src), privateDir(dst)]);
  let tunnel = null;
  try {
    // --fork returns once the socket listens; without --persistent qemu-nbd
    // exits when the copy disconnects.
    await exec(dst, ["qemu-nbd", "--fork", "--pid-file", `${dstDir}/nbd.pid`, "-k", `${dstDir}/nbd.sock`,
      "-f", disk.format, "--cache=none", "--discard=unmap", "--detect-zeroes=unmap", disk.to]);
    tunnel = await forwardUnixSocket(src, `${srcDir}/nbd.sock`, dst, `${dstDir}/nbd.sock`);
    if (entry) entry.state = `copying ${disk.target} (${Math.round(disk.actualSize / 2 ** 20)} MiB used)`;
    await exec(src, ["qemu-img", "convert", "-U", "-n", "--target-is-zero", "-f", disk.format,
      "-O", "raw", "-W", disk.source, `nbd+unix:///?socket=${srcDir}/nbd.sock`], { timeoutMs: LONG });
  } finally {
    await tunnel?.close();
    await exec(dst, ["sh", "-c", 'p=$(cat "$1/nbd.pid" 2>/dev/null) && kill "$p" 2>/dev/null; rm -rf -- "$1"', "sh", dstDir], { check: false }).catch(() => {});
    await exec(src, ["rm", "-rf", "--", srcDir], { check: false }).catch(() => {});
  }
}

async function liveMigrate(p, entry) {
  const { src, dst, uuid } = p;
  const srcDir = await privateDir(src);
  let tunnel = null;
  let watcher = null;
  try {
    // Read-only images (the cloud-init seed) are not mirrored by libvirt:
    // copy them first. Writable disks get empty volumes libvirt mirrors into.
    const ro = p.disks.filter((d) => d.readonly);
    for (const d of ro) await copyDisk(src, dst, d, entry);
    const dstSock = await libvirtSocket(dst);
    tunnel = await forwardUnixSocket(src, `${srcDir}/libvirt.sock`, dst, dstSock);
    const xml = rewriteDomainXml(p.xml, {
      sources: Object.fromEntries(p.disks.map((d) => [d.target, d.to])),
      network: dst.network,
      emulator: p.dstEmulator,
    });
    await writeFile(src, `${srcDir}/domain.xml`, xml);
    // Incremental-backup bitmaps do not survive the storage copy.
    await dropCheckpoints(src, uuid);
    const scope = /session$/.test(dst.libvirtUri || "") ? "session" : "system";
    const { stdout: help } = await virsh(src, ["help", "migrate"], { check: false });
    const rw = p.disks.filter((d) => !d.readonly).map((d) => d.target);
    const argv = [
      "migrate", "--live", "--p2p", "--persistent", "--undefinesource", "--auto-converge", "--verbose",
      "--xml", `${srcDir}/domain.xml`, "--migrateuri", `tcp://${uriHost(dst.address)}`,
      ...(rw.length ? ["--copy-storage-all", "--migrate-disks", rw.join(",")] : []),
      ...(rw.length && help.includes("--disks-uri") ? ["--disks-uri", `tcp://${uriHost(dst.address)}`] : []),
      uuid, `qemu+unix:///${scope}?socket=${srcDir}/libvirt.sock`,
    ];
    entry.state = "migrating";
    let last = { at: Date.now(), processed: -1 };
    watcher = setInterval(async () => {
      const { stdout, code } = await virsh(src, ["domjobinfo", uuid], { check: false }).catch(() => ({ code: 1 }));
      if (code !== 0) return;
      const prog = parseJobProgress(stdout);
      if (prog.processed != null) {
        entry.progress = prog;
        entry.state = prog.total ? `migrating: ${Math.min(99, Math.floor((prog.processed / prog.total) * 100))}%` : "migrating";
        if (prog.processed !== last.processed) last = { at: Date.now(), processed: prog.processed };
        else if (Date.now() - last.at > STALL_MS) {
          entry.state = "aborting: no progress";
          await virsh(src, ["domjobabort", uuid], { check: false }).catch(() => {});
        }
      }
    }, 5000);
    await virsh(src, argv, { timeoutMs: LONG });
  } finally {
    clearInterval(watcher);
    entry.progress = null;
    await tunnel?.close();
    await exec(src, ["rm", "-rf", "--", srcDir], { check: false }).catch(() => {});
  }
}

async function offlineMigrate(p, entry, { start }) {
  const { src, dst, uuid } = p;
  for (const d of p.disks) await copyDisk(src, dst, d, entry);
  const { stdout: inactive } = await virsh(src, ["dumpxml", "--inactive", "--migratable", uuid]);
  const xml = rewriteDomainXml(inactive, {
    sources: Object.fromEntries(p.disks.map((d) => [d.target, d.to])),
    network: dst.network,
    emulator: p.dstEmulator,
    domainType: p.domainType === "kvm" && !p.dstHasKvm ? "qemu" : null,
  });
  entry.state = `defining on ${dst.name}`;
  await virsh(dst, ["define", "/dev/stdin"], { input: xml });
  try {
    await undefineSource(src, uuid);
  } catch (err) {
    // Never leave the guest defined twice: back out on the target.
    await virsh(dst, ["undefine", uuid], { check: false }).catch(() => {});
    throw err;
  }
  if (!start) return null;
  entry.state = `starting on ${dst.name}`;
  // The move itself is done: a failed start is reported, not rolled back.
  return startVm({ vmid: kvmRef(dst.id, uuid) }).then(() => null, (err) => `Moved, but it did not start on ${dst.name}: ${err.message}`);
}

async function undefineSource(src, uuid) {
  let flags = ["--snapshots-metadata", "--checkpoints-metadata"];
  for (;;) {
    try {
      await virsh(src, ["undefine", uuid, ...flags]);
      return;
    } catch (err) {
      const unknown = flags.find((f) => err.message.includes(f.slice(2)));
      if (!unknown) throw err;
      flags = flags.filter((f) => f !== unknown);
    }
  }
}

/**
 * Move a guest to another KVM host. Resolves when done with
 * { fromVmid, vmid, mode, host, backups: { moved, kept, note } }.
 * Throws at once (before claiming the guest) when a pre-check fails.
 *   mode    "live" (running guests) or "offline"; default by state
 *   start   offline only: start on the target afterwards (default: if it ran)
 */
export async function migrateGuest({ vmid, targetHostId, mode = null, moveBackups = true, start = null, onState = null }) {
  const first = await inspect(vmid, targetHostId, mode);
  if (first.blockers.length) throw fail(first.blockers.join(" "));
  const entry = claimGuest(first.uuid, "migration");
  entry.to = first.dst.name;
  try {
    entry.state = "checking";
    onState?.(entry);
    // Check again under the claim: nothing may have changed in between.
    const p = await inspect(vmid, targetHostId, first.mode);
    if (p.blockers.length) throw fail(p.blockers.join(" "));
    const { src, dst, uuid } = p;
    const wasRunning = p.state === "running";
    if (p.mode === "offline" && wasRunning) {
      entry.state = "shutting down";
      await virsh(src, ["shutdown", uuid]);
      if (!(await waitForState(src, uuid, "stopped", 5 * 60 * 1000))) {
        throw fail("The guest did not shut down within 5 minutes; nothing was moved. Shut it down and try again.");
      }
    }
    entry.state = "preparing";
    const created = await createVolumes(dst, p.disks);
    let startNote = null;
    try {
      if (p.mode === "live") await liveMigrate(p, entry);
      else startNote = await offlineMigrate(p, entry, { start: start ?? wasRunning });
    } catch (err) {
      // Libvirt removes the target domain of a failed live migration; we
      // remove the volumes we made. The guest stays where it was.
      if ((await virsh(dst, ["dominfo", uuid], { check: false })).code !== 0) await deleteVolumes(dst, created);
      if (p.mode === "offline" && wasRunning && (await domState(src, uuid).catch(() => null)) === "stopped") {
        await virsh(src, ["start", uuid], { check: false }).catch(() => {});
      }
      throw err;
    }
    // The guest now lives on dst. From here on, errors are cleanup notes.
    entry.state = "cleaning up";
    const notes = startNote ? [startNote] : [];
    await deleteVolumes(src, p.disks.map((d) => d.source)).catch((e) => notes.push(`Old disks on ${src.name} were not removed: ${e.message}`));
    const backups = moveBackups ? await moveBackupSets(src, dst, uuid, entry) : { moved: 0, kept: 0, note: "" };
    if (backups.note) notes.push(backups.note);
    return {
      fromVmid: kvmRef(src.id, uuid),
      vmid: kvmRef(dst.id, uuid),
      name: p.name,
      mode: p.mode,
      from: src.name,
      host: dst.name,
      backups,
      notes,
    };
  } finally {
    releaseGuest(first.uuid, entry);
  }
}
