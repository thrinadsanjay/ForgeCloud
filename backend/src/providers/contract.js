// The compute provider contract.
//
// Every provider module exports the functions below with the argument shapes
// Proxmox has always used (an object with `vmid`, plus a few fields). Callers
// pick the module with hypervisorFor(id) from providers/index.js and never
// branch on the provider themselves. A provider that cannot do something throws
// an Error with status 400, and declares it in `capabilities` so the UI can
// hide the action instead.
//
// Identity: `vmid` is a Proxmox VMID (number) or a provider ref string such as
// "kvm:<hostId>:<uuid>" (see refs.js).
//
// Lifecycle         getNextVmid({templateVmid}), cloneVm({templateVmid,newVmid,hostname}),
//                   waitForUnlock({vmid}), deleteVm({vmid})
// Power             startVm, stopVm, shutdownVm, rebootVm, resetVm, getVmStatus({vmid})
// Sizing            editVm({vmid,cores,memory(MiB),diskGB}), configureVm, getDiskSizeGB,
//                   attachDisk({vmid,sizeGB})
// Network/cloud-init setVmNetwork, storageSupportsSnippets, uploadSnippet({filename,content}),
//                   setCicustom({vmid,file}), setCloudInit, setAnsibleBootstrapCi,
//                   readSnippetContent, deleteSnippet
// Metadata          getResourceTags, setTags({vmid,tags[]}), setVmTags, getResourceOsType
// Guest agent       getGuestAgentIp({vmid})
// Snapshots         listSnapshots, createSnapshot({vmid,snapname,description,vmstate}),
//                   rollbackSnapshot, deleteSnapshot
// Inventory         listAllVms(), listAllContainers()
// Containers        cloneContainer, configureContainer, startContainer, ... (Proxmox only)
//
// capabilities: { provider, vms, containers, snapshots, snapshotRam, backups,
//                 resize, attachDisk, console: "vnc" | null, tags, cloudInit }

export const CONTRACT_FUNCTIONS = [
  "getNextVmid", "cloneVm", "waitForUnlock", "deleteVm",
  "startVm", "stopVm", "shutdownVm", "rebootVm", "resetVm", "getVmStatus",
  "editVm", "configureVm", "getDiskSizeGB", "attachDisk",
  "setVmNetwork", "storageSupportsSnippets", "uploadSnippet", "setCicustom", "setCloudInit",
  "setAnsibleBootstrapCi", "readSnippetContent", "deleteSnippet",
  "getResourceTags", "setTags", "setVmTags", "getResourceOsType",
  "getGuestAgentIp",
  "listSnapshots", "createSnapshot", "rollbackSnapshot", "deleteSnapshot",
  "listAllVms", "listAllContainers",
  "cloneContainer", "configureContainer", "startContainer", "stopContainer",
  "shutdownContainer", "rebootContainer", "deleteContainer", "editContainer", "getContainerIp",
];
