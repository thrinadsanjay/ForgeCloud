import { placeableKvmHosts } from "./kvmHostStore.js";
import { kvmTemplateRef } from "../refs.js";

/**
 * VM templates offered by KVM hosts (volumes an admin named in Admin → KVM
 * hosts). Hosts in maintenance mode offer none: they take no new guests.
 */
export function kvmVmTemplates() {
  const out = [];
  for (const host of placeableKvmHosts()) {
    for (const [volume, meta] of Object.entries(host.templates || {})) {
      if (!meta?.osName) continue;
      let id;
      try { id = kvmTemplateRef(host.id, volume); } catch { continue; }
      out.push({
        id,
        vmid: id,
        name: `${meta.osName}`,
        osName: meta.osName,
        type: "vm",
        provider: "kvm",
        hostId: host.id,
        hostName: host.name,
        defaultUser: meta.credUser || "root",
        connectivity: "ssh",
        port: 22,
        packageManager: meta.packageManager || "apt",
        cloudInitFile: null,
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
