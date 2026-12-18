import * as pve from "./proxmox/proxmoxService.js";
import * as kvm from "./kvm/kvmDriver.js";
import { enabledKvmHosts } from "./kvm/kvmHostStore.js";
import { isKvmRef, isKvmTemplateRef, parseKvmRef } from "./refs.js";

export { kvmVmTemplates } from "./kvm/kvmTemplates.js";

export * from "./refs.js";
export { pve, kvm };

export const PROXMOX_CAPABILITIES = Object.freeze({
  provider: "proxmox",
  vms: true,
  containers: true,
  snapshots: true,
  snapshotRam: true,
  backups: true,
  resize: true,
  attachDisk: true,
  console: "vnc",
  tags: true,
  cloudInit: true,
});

/** The provider module that owns a guest id or template id. */
export function hypervisorFor(id) {
  return isKvmRef(id) || isKvmTemplateRef(id) ? kvm : pve;
}

export function providerName(id) {
  return isKvmRef(id) || isKvmTemplateRef(id) ? "kvm" : "proxmox";
}

export function capabilitiesFor(id) {
  if (!isKvmRef(id)) return PROXMOX_CAPABILITIES;
  try {
    return kvm.capabilitiesForHost(parseKvmRef(id).hostId);
  } catch {
    return kvm.capabilities;
  }
}

/**
 * Every VM / container across providers, in Proxmox's list shape plus
 * `provider` (and `hostId` for KVM). A provider that is down contributes
 * nothing; `errors` says which.
 */
export async function listAllGuests() {
  const errors = {};
  const [vms, cts, kvmVms] = await Promise.all([
    pve.listAllVms({}).catch((e) => { errors.proxmox = e.message; return []; }),
    pve.listAllContainers({}).catch((e) => { errors.proxmox = errors.proxmox || e.message; return []; }),
    enabledKvmHosts().length ? kvm.listAllVms().catch((e) => { errors.kvm = e.message; return []; }) : [],
  ]);
  return {
    vms: [...vms.map((v) => ({ ...v, provider: "proxmox" })), ...kvmVms],
    containers: cts.map((c) => ({ ...c, provider: "proxmox" })),
    errors,
  };
}
