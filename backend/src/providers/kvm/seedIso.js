import { execFile } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";
import { exec, writeFile } from "./sshExec.js";

const execFileP = promisify(execFile);

// NoCloud seed for cloud-init: an ISO labelled "cidata" holding user-data,
// meta-data and network-config. Built in the Nexus Forge container when it has
// xorriso/genisoimage, otherwise on the KVM host (cloud-localds, genisoimage or
// xorriso there), then stored as a raw volume in the host's storage pool.

export const DEFAULT_NETWORK_CONFIG = [
  "version: 2",
  "ethernets:",
  "  primary:",
  "    match:",
  '      name: "e*"',
  "    dhcp4: true",
  "    dhcp6: false",
  // DHCP identity from the MAC, not from /etc/machine-id: a guest restored
  // as a copy carries its source's machine-id and would get the same lease.
  "    dhcp-identifier: mac",
  "",
].join("\n");

export function metaData({ instanceId, hostname }) {
  const safeHost = String(hostname || "guest").replace(/[^A-Za-z0-9.-]/g, "-").slice(0, 63);
  return `instance-id: ${instanceId}\nlocal-hostname: ${safeHost}\n`;
}

/**
 * Minimal user-data when no richer cloud-config was supplied. freshMachineId:
 * the disk is a copy of another guest (restored backup), so give it its own
 * /etc/machine-id (used by systemd, journald and DHCP clients).
 */
export function minimalUserData({ hostname, freshMachineId = false }) {
  const safeHost = String(hostname || "guest").replace(/[^A-Za-z0-9.-]/g, "-").slice(0, 63);
  return [
    "#cloud-config",
    `hostname: ${safeHost}`,
    "preserve_hostname: false",
    "package_update: false",
    "packages: [qemu-guest-agent]",
    "runcmd:",
    "  - [sh, -c, 'systemctl enable --now qemu-guest-agent || true']",
    ...(freshMachineId
      ? ["  - [sh, -c, 'rm -f /etc/machine-id /var/lib/dbus/machine-id && systemd-machine-id-setup && { [ -d /var/lib/dbus ] && ln -sf /etc/machine-id /var/lib/dbus/machine-id; true; }']"]
      : []),
    "",
  ].join("\n");
}

const AGENT_RUNCMD = [
  "  - [sh, -c, 'command -v qemu-ga >/dev/null || (apt-get update -qq && apt-get install -y -qq qemu-guest-agent) || dnf -y -q install qemu-guest-agent || yum -y -q install qemu-guest-agent || zypper -n -q install qemu-guest-agent || true']",
  "  - [sh, -c, 'systemctl enable --now qemu-guest-agent || true']",
];

/**
 * Make sure the guest agent gets installed: Nexus Forge prefers it for IP
 * discovery (the DHCP lease covers the gap on libvirt NAT networks). It goes
 * in runcmd, which runs after sshd is up: in bootcmd a slow mirror would hold
 * back SSH. Merges into an existing top-level `runcmd:` block list rather
 * than adding a second key (YAML keeps only one of them).
 */
export function ensureGuestAgent(userData) {
  const text = String(userData || "");
  if (!text.startsWith("#cloud-config") || /qemu-guest-agent/.test(text)) return text;
  const block = /^runcmd:[ \t]*\r?$/m.exec(text);
  if (block) {
    const at = block.index + block[0].length;
    return `${text.slice(0, at)}\n${AGENT_RUNCMD.join("\n")}${text.slice(at)}`;
  }
  if (/^runcmd:/m.test(text)) return text; // flow-style list: leave the admin's file alone
  return `${text.replace(/\s*$/, "")}\n# added by Nexus Forge (KVM): IP discovery uses the guest agent\nruncmd:\n${AGENT_RUNCMD.join("\n")}\n`;
}

const LOCAL_TOOLS = [
  ["xorriso", (out, files) => ["-as", "mkisofs", "-quiet", "-output", out, "-volid", "cidata", "-joliet", "-rock", ...files]],
  ["genisoimage", (out, files) => ["-quiet", "-output", out, "-volid", "cidata", "-joliet", "-rock", ...files]],
  ["mkisofs", (out, files) => ["-quiet", "-output", out, "-volid", "cidata", "-joliet", "-rock", ...files]],
];

async function buildLocally(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-forge-seed-"));
  try {
    const names = [];
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(dir, name), content, { mode: 0o600 });
      names.push(name);
    }
    for (const [tool, args] of LOCAL_TOOLS) {
      try {
        await execFileP(tool, args("seed.iso", names), { cwd: dir, timeout: 30_000 });
        return await fs.readFile(path.join(dir, "seed.iso"));
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw err;
      }
    }
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// Runs on the host with the temp directory as $1. Constant text: no user input.
const HOST_BUILD_SCRIPT = [
  'cd "$1" || exit 1',
  "if command -v cloud-localds >/dev/null 2>&1; then cloud-localds -N network-config seed.iso user-data meta-data",
  "elif command -v genisoimage >/dev/null 2>&1; then genisoimage -quiet -output seed.iso -volid cidata -joliet -rock user-data meta-data network-config",
  "elif command -v xorriso >/dev/null 2>&1; then xorriso -as mkisofs -quiet -output seed.iso -volid cidata -joliet -rock user-data meta-data network-config",
  "else echo 'no ISO tool on host: install cloud-image-utils, genisoimage or xorriso' >&2; exit 3; fi",
].join("\n");

/**
 * Build the seed and store it as <volume> in <pool>. Returns the volume path.
 */
export async function uploadSeed(host, { pool, volume, userData, metaData: meta, networkConfig = DEFAULT_NETWORK_CONFIG, virsh }) {
  const files = { "user-data": userData, "meta-data": meta, "network-config": networkConfig };
  const { stdout: tmpOut } = await exec(host, ["mktemp", "-d", "/tmp/nexus-forge-seed.XXXXXX"]);
  const tmp = tmpOut.trim();
  if (!/^\/tmp\/nexus-forge-seed\.[A-Za-z0-9]+$/.test(tmp)) throw new Error(`unexpected temp dir on host: ${tmp}`);
  try {
    const iso = await buildLocally(files).catch(() => null);
    if (iso) {
      await writeFile(host, `${tmp}/seed.iso`, iso);
    } else {
      for (const [name, content] of Object.entries(files)) await writeFile(host, `${tmp}/${name}`, content);
      await exec(host, ["sh", "-c", HOST_BUILD_SCRIPT, "sh", tmp]);
    }
    const { stdout: size } = await exec(host, ["stat", "-c", "%s", `${tmp}/seed.iso`]);
    await virsh(host, ["vol-delete", "--pool", pool, volume], { check: false });
    await virsh(host, ["vol-create-as", pool, volume, String(Number(size.trim()) || 1048576), "--format", "raw"]);
    await virsh(host, ["vol-upload", "--pool", pool, volume, `${tmp}/seed.iso`]);
    const { stdout: volPath } = await virsh(host, ["vol-path", "--pool", pool, volume]);
    return volPath.trim();
  } finally {
    await exec(host, ["rm", "-rf", tmp], { check: false }).catch(() => {});
  }
}
