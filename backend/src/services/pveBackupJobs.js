// Proxmox backup jobs that Nexus Forge manages: one cluster vzdump job per
// guest, found again by the marker in its comment.

export const backupComment = (vmid) => `nexus-forge-backup-vmid-${vmid}`;

export function parseKeepLast(job) {
  const prune = job?.["prune-backups"];
  if (prune) {
    const m = /keep-last=(\d+)/.exec(prune);
    if (m) return Number(m[1]);
  }
  if (job?.maxfiles != null) return Number(job.maxfiles);
  return null;
}

export function normalizeBackupJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    enabled: job.enabled === 1 || job.enabled === "1" || job.enabled === true,
    storage: job.storage || "",
    schedule: job.schedule || "",
    mode: job.mode || "snapshot",
    keepLast: parseKeepLast(job),
  };
}
