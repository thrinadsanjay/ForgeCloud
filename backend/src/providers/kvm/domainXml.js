// Builds libvirt domain XML for Nexus Forge guests and the metadata element we
// keep inside it (tags, OS type, hostname, cloud-init seed volume).

export const META_NS = "https://nexus-forge.dev/xmlns/guest/1";
export const META_KEY = "nf";

export function xmlEscape(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function metadataAttrs(meta = {}) {
  return Object.entries(meta)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => ` ${k}="${xmlEscape(v)}"`)
    .join("");
}

/** The <guest/> metadata element (without namespace prefix: virsh adds it). */
export function metadataXml(meta = {}) {
  return `<guest${metadataAttrs(meta)}/>`;
}

/** Parse the attributes of a <guest .../> metadata element. */
export function parseMetadata(xml) {
  const out = {};
  const m = /<(?:[A-Za-z0-9]+:)?guest\b([^>]*)\/?>/.exec(String(xml || ""));
  if (!m) return out;
  const re = /([A-Za-z_][A-Za-z0-9_.:-]*)="([^"]*)"/g;
  let a;
  while ((a = re.exec(m[1]))) {
    if (a[1].startsWith("xmlns")) continue;
    out[a[1]] = a[2]
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }
  return out;
}

/**
 * @param o.name        libvirt domain name
 * @param o.uuid        domain UUID
 * @param o.title       shown in virt-manager (hostname)
 * @param o.cpu         vCPUs
 * @param o.memoryMB    RAM in MiB
 * @param o.diskPath    path of the OS disk (qcow2)
 * @param o.network     libvirt network name, or "bridge:<br>"
 * @param o.accel       "kvm" (hardware) or "qemu" (TCG emulation, no /dev/kvm)
 * @param o.meta        metadata attributes
 * @param o.extraDisks  more qcow2 disks: [{ path, target }] (vdb, vdc, ...)
 */
export function buildDomainXml(o) {
  const cpu = Math.max(1, Math.floor(Number(o.cpu) || 1));
  const mem = Math.max(256, Math.floor(Number(o.memoryMB) || 1024));
  const accel = o.accel === "qemu" ? "qemu" : "kvm";
  const net = String(o.network || "default");
  const iface = net.startsWith("bridge:")
    ? `<interface type="bridge"><source bridge="${xmlEscape(net.slice(7))}"/><model type="virtio"/></interface>`
    : `<interface type="network"><source network="${xmlEscape(net)}"/><model type="virtio"/></interface>`;
  return [
    `<domain type="${accel}">`,
    `  <name>${xmlEscape(o.name)}</name>`,
    `  <uuid>${xmlEscape(o.uuid)}</uuid>`,
    o.title ? `  <title>${xmlEscape(o.title)}</title>` : null,
    `  <metadata>`,
    `    <${META_KEY}:guest xmlns:${META_KEY}="${META_NS}"${metadataAttrs(o.meta)}/>`,
    `  </metadata>`,
    `  <memory unit="MiB">${mem}</memory>`,
    `  <currentMemory unit="MiB">${mem}</currentMemory>`,
    `  <vcpu placement="static">${cpu}</vcpu>`,
    `  <os>`,
    `    <type arch="x86_64" machine="q35">hvm</type>`,
    `    <boot dev="hd"/>`,
    `  </os>`,
    `  <features><acpi/><apic/></features>`,
    accel === "kvm" ? `  <cpu mode="host-passthrough" check="none" migratable="on"/>` : null,
    `  <clock offset="utc"/>`,
    `  <on_poweroff>destroy</on_poweroff>`,
    `  <on_reboot>restart</on_reboot>`,
    `  <on_crash>destroy</on_crash>`,
    `  <devices>`,
    `    <disk type="file" device="disk">`,
    `      <driver name="qemu" type="qcow2" discard="unmap"/>`,
    `      <source file="${xmlEscape(o.diskPath)}"/>`,
    `      <target dev="vda" bus="virtio"/>`,
    `    </disk>`,
    ...(o.extraDisks || []).flatMap((d) => [
      `    <disk type="file" device="disk">`,
      `      <driver name="qemu" type="qcow2" discard="unmap"/>`,
      `      <source file="${xmlEscape(d.path)}"/>`,
      `      <target dev="${xmlEscape(d.target)}" bus="virtio"/>`,
      `    </disk>`,
    ]),
    `    ${iface}`,
    `    <channel type="unix"><target type="virtio" name="org.qemu.guest_agent.0"/></channel>`,
    `    <serial type="pty"><target port="0"/></serial>`,
    `    <console type="pty"><target type="serial" port="0"/></console>`,
    `    <graphics type="vnc" port="-1" autoport="yes" listen="127.0.0.1"><listen type="address" address="127.0.0.1"/></graphics>`,
    `    <video><model type="virtio"/></video>`,
    `    <memballoon model="virtio"/>`,
    `    <rng model="virtio"><backend model="random">/dev/urandom</backend></rng>`,
    `  </devices>`,
    `</domain>`,
    "",
  ].filter((l) => l !== null).join("\n");
}

/**
 * Volume XML for `virsh vol-create`. vol-create-as makes qcow2 v2 (compat
 * 0.10) images, which cannot grow once they have internal snapshots; this
 * pins compat 1.1.
 * @param o.name            volume name
 * @param o.capacityBytes   virtual size
 * @param o.backingPath     optional backing file (linked clone)
 * @param o.backingFormat   "qcow2" or "raw"
 */
export function buildVolumeXml(o) {
  const bytes = Math.max(1, Math.floor(Number(o.capacityBytes) || 0));
  return [
    "<volume>",
    `  <name>${xmlEscape(o.name)}</name>`,
    `  <capacity unit="bytes">${bytes}</capacity>`,
    "  <target>",
    o.format === "raw" ? '    <format type="raw"/>' : '    <format type="qcow2"/>',
    o.format === "raw" ? null : "    <compat>1.1</compat>",
    "  </target>",
    o.backingPath
      ? `  <backingStore><path>${xmlEscape(o.backingPath)}</path><format type="${o.backingFormat === "raw" ? "raw" : "qcow2"}"/></backingStore>`
      : null,
    "</volume>",
    "",
  ].filter((l) => l !== null).join("\n");
}
