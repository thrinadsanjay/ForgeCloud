// Resource ids: a Proxmox VMID (123) or a KVM ref (kvm:<hostId>:<domainUuid>).

export function isKvmId(vmid) {
  return typeof vmid === "string" && vmid.startsWith("kvm:");
}

/** Short label for messages: "VMID 123" or "KVM a11b948f". */
export function resourceLabel(vmid) {
  return isKvmId(vmid) ? `KVM ${vmid.split(":")[2]?.slice(0, 8) || ""}` : `VMID ${vmid}`;
}
