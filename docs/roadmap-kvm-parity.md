# KVM/libvirt provider and the road to Proxmox parity

Nexus Forge drives two kinds of compute:

* **Proxmox VE**, through its HTTPS API (as before), and
* **plain KVM/QEMU hosts**, through `virsh` over SSH. No agent is installed on the host, and no
  libvirt TCP/TLS listener has to be opened.

This page covers what the KVM provider does today (Phase 1), how to prepare a host, how it
works, and the plan for the later phases.

## Phase 1: what works today

| Feature | Proxmox VE | KVM/libvirt |
|---|---|---|
| Catalog templates | VM templates mapped under Admin → Mappings | qcow2/raw images in the host's template pool, described under Admin → KVM hosts → Templates |
| Provisioning | full clone | linked clone (qcow2 overlay on the template image, compat 1.1) |
| cloud-init | Proxmox cloud-init drive and snippets | NoCloud seed (user-data, meta-data, network-config) on a read-only virtio disk |
| CPU / RAM / OS-disk resize | yes | yes (applied on the next reboot, which then does a shutdown + start, as on Proxmox) |
| Extra data disk | yes | yes (virtio, `vdb`…`vdh`) |
| Power: start, shutdown, stop, reboot, reset | yes | yes |
| Snapshots | yes, with or without RAM | yes: qcow2 internal snapshots, which include RAM when the guest is running |
| Guest IP discovery | QEMU guest agent | guest agent, else the libvirt DHCP lease |
| Browser screen console (noVNC) | yes (new in Nexus Forge) | yes (VNC on the host's loopback, relayed through the SSH connection) |
| SSH terminal, Ansible, app installs | yes | yes (same code: they talk to the guest, not the hypervisor) |
| Ownership tags, expiry, quotas, approvals, chargeback | yes | yes (tags live in the domain's libvirt metadata) |
| Scheduled backups | vzdump jobs | full backups to the host's backup directory, daily/weekly, keep-last retention (Phase 2, see below) |
| Restore | in Proxmox | over the same guest, or as a new guest (admins) |
| LXC containers and stacks | yes | no |

The UI marks KVM guests with a **KVM** badge and hides the actions a provider cannot do (each
guest carries a `capabilities` object).

## Preparing a KVM host

Any Linux machine with KVM and libvirt works: Debian/Ubuntu, RHEL/Rocky/Alma, Fedora, Arch, …

```bash
# Debian/Ubuntu
apt install qemu-system-x86 qemu-utils libvirt-daemon-system cloud-image-utils
# RHEL family
dnf install qemu-kvm qemu-img libvirt cloud-utils && systemctl enable --now libvirtd
# qemu-nbd (for offline migration) comes with qemu-utils / qemu-img
# Optional, for file-level restore from backups
apt install libguestfs-tools      # or: dnf install guestfs-tools
```

1. **Pools.** Nexus Forge needs a storage pool for guest disks (`default` is fine) and a pool
   that holds template images; it can be the same pool, but a separate one keeps the catalog
   tidy:
   ```bash
   virsh pool-define-as templates dir --target /var/lib/libvirt/templates
   virsh pool-build templates && virsh pool-start templates && virsh pool-autostart templates
   ```
2. **Network.** The libvirt `default` NAT network works out of the box (IP discovery can use its
   DHCP leases). For guests on your LAN, create a Linux bridge and set the host's network to
   `bridge:br0`. Guests then need the QEMU guest agent for IP discovery; Nexus Forge's seed
   installs it on first boot.
3. **Templates.** Copy cloud images (Ubuntu, Debian, Rocky, Alma, Fedora… the `*.qcow2` /
   `*.img` "cloud" or "generic cloud" builds) into the template pool and run
   `virsh pool-refresh templates`.
4. **SSH access.** Create a key pair for Nexus Forge, and put the public key in
   `authorized_keys` of `root`, or of a user in the `libvirt` group that can run `virsh -c
   qemu:///system`.
5. **Add the host** under Admin → KVM hosts, paste the private key, press **Test**, compare the
   fingerprint shown with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the host, and
   accept it. **Check host** runs the pre-flight checklist (KVM acceleration, libvirt, qemu-img,
   a seed-ISO tool, pools, network). Under **Templates**, give each image a catalog name, the
   default login user and the package manager: it then appears on the Provision page.
6. **Backups (optional).** Give the host a **Backup directory**, an absolute path on the host
   such as `/var/lib/libvirt/backups`. Leave it empty to turn backups off for that host. QEMU writes
   live backups into it itself, so the directory must be writable by the QEMU process: keep it
   under `/var/lib/libvirt` (AppArmor and SELinux already allow that), or label another path
   (`semanage fcontext -a -t virt_image_t '/srv/backups(/.*)?' && restorecon -R /srv/backups`).
   For off-host copies, mount NFS there or sync it elsewhere. **Check host** reports whether the
   directory is writable, its free space, and whether libvirt supports live backups
   (`virsh backup-begin`, libvirt ≥ 7.2 with QEMU ≥ 4.2).

## How it works

* **Identity.** A Proxmox guest is still its numeric VMID. A KVM guest is
  `kvm:<hostId>:<domainUuid>` and a KVM template `kvmtpl:<hostId>:<volume>`. Both are safe in
  URLs and are what ownership, expiry, jobs and audit records store.
* **Provider contract.** `backend/src/providers/contract.js` lists the functions every provider
  implements (Proxmox's names and argument shapes). `hypervisorFor(id)` picks the module, so the
  provisioner, the resource routes, expiry enforcement and the assistant do not branch on the
  provider.
* **Metadata.** Tags, hostname, OS type, the template and the seed volume are kept in a
  `<nf:guest>` element (namespace `https://nexus-forge.dev/xmlns/guest/1`) inside the domain XML,
  so they travel with the domain and survive a Nexus Forge reinstall.
* **Security.** Every SSH command is an argument vector quoted for the remote shell; no user
  input is interpolated into a script. The host key is pinned on the first **Test** and checked
  on every connection: a changed key stops all calls until an admin forgets the old key and
  accepts the new one. VNC listens on `127.0.0.1` of the host only; the browser reaches it
  through a one-time, 30-second console ticket and the SSH connection. The private key is
  stored in PostgreSQL (see suggestion 1 below).
* **Seed ISO.** Built in the Nexus Forge container with `xorriso` when present, otherwise on the
  host with `cloud-localds`, `genisoimage` or `xorriso`, and uploaded into the guest pool. It is
  attached as a read-only virtio disk: the slim kernels in some minimal cloud images have no
  SATA driver.

## Backups and restore (Phase 2)

* **Where.** One directory per backup under `<backupDir>/<guest uuid>/<UTC stamp>/`. It holds
  one flattened qcow2 per disk (`vda.qcow2`, `vdb.qcow2`, …), the domain XML, and `backup.json`,
  a manifest written last. A directory without a manifest is incomplete; incomplete backups
  older than six hours are pruned. The seed disk is not backed up: it is rebuilt on restore.
* **Modes**, the same choice as vzdump:
  * *snapshot*: no downtime. A running guest is copied live with `virsh backup-begin`
    (push mode); a stopped guest is copied with `qemu-img convert`.
  * *suspend*: pause the guest, copy, resume.
  * *stop*: shut the guest down cleanly, copy, start it again.
* **Schedules.** The **Configure backup** dialog keeps one schedule per guest: daily `HH:MM`
  or weekly `mon HH:MM`, in the Nexus Forge server's time zone (shown in the dialog), plus keep-last
  N. Nexus Forge runs them itself; there is no cron on the host. A host runs one backup or
  restore at a time and the others wait their turn. A schedule is disabled when its guest or
  host is deleted. Failures notify the admins and the owner and are written to the audit log.
  **Back up now** starts one at once.
* **Incremental backups** (a switch in the dialog, on by default for new schedules). Each live
  backup also creates a libvirt checkpoint `nf-<backup id>`, a dirty bitmap in each disk. The
  next live backup copies only the clusters written since then, often a few MiB instead of the
  whole disk. Its files are qcow2 overlays whose backing file is the previous backup's file
  (`../<parent id>/vda.qcow2`), so a backup set is restored by reading its whole chain. After
  **Full backup every** N backups (7 by default) a new full backup starts a new chain.
  * Retention keeps the newest N backups *and every backup they build on*, so with chains it can
    keep more than N sets. A backup that newer ones build on cannot be deleted on its own.
  * A full backup is taken instead when there is no usable checkpoint. That happens after a
    snapshot revert, a restore over the guest, a change of disks, the end of a chain, or an
    unusable bitmap (QEMU crashed); the backup list says why in its manifest (`fullReason`).
    Suspend- and stop-mode backups and backups of a stopped guest are always full copies, and
    the chain goes on from the last live backup.
  * Checkpoints and internal snapshots can coexist, but QEMU cannot revert a snapshot while
    the disk has bitmaps. Nexus Forge therefore deletes the guest's checkpoints before a
    revert. libvirt 10 can delete checkpoints of a shut-off guest only as metadata, so the
    bitmaps are then removed with `qemu-img bitmap --remove`. Deleting a guest also removes
    its checkpoint metadata.
* **Restore over this guest.** For owners and admins. The guest must be stopped. The backup's
  disks are copied into new volumes, the guest is switched to them, and the old disks and
  all of the guest's snapshots are deleted.
* **Restore as a new guest.** For admins only, because it creates a guest outside the request
  and quota flow. The copy gets a new UUID, MAC address, hostname and cloud-init instance-id.
  On first boot it also gets a fresh machine-id, so it gets its own DHCP lease. It keeps the
  source's owner and expiry policy.
* **Off-site copies.** Under **Admin → KVM hosts → Off-site backup targets**, add an
  S3-compatible bucket (AWS S3, MinIO, Ceph RGW, Backblaze B2, Wasabi…) and pick it as a host's
  **Off-site copies to**. **Test** checks that the bucket is reachable and writable.
  * After each backup, Nexus Forge uploads every complete set that the bucket lacks, oldest
    first, so a parent always lands before the incremental sets that build on it. Objects are
    keyed `<prefix>/kvm/<guest uuid>/<backup id>/<file>`. `backup.json` goes last and marks a
    complete copy, as on the host. Incremental files keep their relative backing paths, so a
    downloaded chain works as is.
  * Data streams host → Nexus Forge → bucket over the existing SSH connection. The KVM hosts
    need no S3 tools, and the bucket keys never leave Nexus Forge.
  * The bucket has its own keep-last (14 by default), separate from the host's, so it can keep a
    longer history. It is chain-aware in the same way.
  * The backup list shows where each set is (**Host**, **Off-site**). A restore of a set that is
    only off-site, or whose chain is partly off-site, downloads the missing sets to the host
    first. This also works after the host's backup directory was lost. Deleting a set deletes
    both copies.
  * A failed upload doesn't fail the backup. The dialog shows the last off-site copy and its
    error, and admins and the owner are notified. **Copy off-site now** uploads whatever is
    missing, for example right after a target was assigned.
  * Give the key only list, get, put and delete on that bucket. Turn on bucket versioning or
    object lock if the copies must survive a compromised Nexus Forge server.
* **File-level restore.** **Files…** on a backup opens a read-only file browser. Folders can be
  browsed and filtered, files downloaded, and folders downloaded as `.tar.gz`. A set that is only
  off-site is downloaded to the host first.
  * How it works: libguestfs (`guestfish`) starts a small helper VM on the KVM host that opens
    the backup's disks read-only, incremental chains included. The guest OS is mounted with its
    own fstab layout; other filesystems (data disks, LVM volumes, btrfs subvolumes) appear as
    extra volumes. The tree is exposed on the host through FUSE under
    `/run/nexus-forge/browse/` and read with ordinary tools over SSH. Nothing from the guest
    runs on the host.
  * Guest data is untrusted. Every path is resolved on the host and must stay inside the
    backup, so a guest symlink such as `/etc/x -> /etc/shadow` can never reach the host's files.
    Links to absolute paths are followed inside the backup instead.
  * Downloads use one-time links that are valid for a minute, so big files stream straight to
    the browser. Opening a backup and each download are written to the audit log.
  * Each open backup holds a helper VM (about 0.75 GiB of RAM). At most two are open per host,
    and each closes when the window closes, after 15 minutes without use, or before its backup
    is deleted or pruned.
  * Needs `libguestfs-tools` (Debian/Ubuntu) or `guestfs-tools` (RHEL/Fedora), FUSE, and a
    readable kernel in `/boot` for the helper VM. **Check host** reports this. Opening takes a few
    seconds with KVM, and up to a minute on hosts without hardware virtualization.
* **The Backups page** (top menu) shows backups across Proxmox and KVM in one place.
  * Every guest the user can see is listed with its schedule, its last run, how many backups it
    has, their size, and its off-site copies. Filters pick out guests without a schedule and those
    whose last backup failed. **Manage…** opens the guest's backup dialog. For Proxmox guests
    that dialog now also lists the guest's vzdump archives on the node's backup storages, with
    **Restore as new…** (admins: the archive is restored under the next free VMID and the
    guest is untouched) and **Delete**. Restoring over the guest stays in the Proxmox UI.
  * Admins also see **Backups of deleted guests**: KVM backup sets whose guest no longer
    exists on any host, per host and per off-site bucket, and Proxmox archives whose VMID is
    gone. Each can be restored as a new guest or deleted.
  * Restoring a KVM orphan is the disaster-recovery path. Pick a backup, a target host and a
    name. Sets that aren't on the target host yet, the whole incremental chain included, are
    copied there first, from another host over SSH or from the bucket. So a guest whose host
    has died can be brought back on another host straight from the off-site copy.
  * A host that doesn't answer could make its guests' backups look orphaned. When that
    happens, the page marks every orphan as uncertain and says which source failed.
  * The page refreshes its view every 15 seconds at most; **Refresh** asks every host and
    bucket again.

## Moving guests between KVM hosts (Phase 3)

Admins use **Migrate to another host** in a KVM guest's row menu. The dialog checks the move
first and lists what stands in the way: snapshots, UEFI, a CD-ROM with media, a name or file that
already exists on the target, or too little free space in the target pool. It also names what
will change.

* **Live** (running guests, no downtime). The source host's libvirt migrates the guest
  peer-to-peer and copies its disks while it runs (`virsh migrate --live --p2p
  --copy-storage-all`).
  * The hosts never get SSH keys or other credentials for each other. Nexus Forge already has
    an SSH connection to each, so it forwards a private unix socket on the source host to the
    target's libvirt socket, and libvirt's control connection goes through that tunnel.
  * Memory and disk data go straight from QEMU to QEMU. **The source host must reach the target's
    address on TCP 49152-49215** (libvirt's migration ports); open them between your KVM hosts.
  * Busy guests are throttled until the copy converges (`--auto-converge`). A migration that
    moves no data for 5 minutes is aborted, and the guest keeps running on the source.
* **Offline** (stopped guests, or running guests that are shut down, moved and started again).
  * Each disk is copied with `qemu-img convert` into a `qemu-nbd` export of a new volume on the
    target, through the same kind of tunnel. So it also works when the hosts cannot reach each
    other.
  * Linked clones are flattened, so the target needs no copy of the template. Zero clusters are
    not sent, and thin disks stay thin.
* **What moves.** The guest keeps its UUID, name, MAC address, size and tags. Its disks and its
  cloud-init seed are copied into the target's storage pool, and its NICs join the target's
  network or bridge.
  * Its id in Nexus Forge (`kvm:<host>:<uuid>`) changes, so ownership, expiry and the backup
    schedule move to the new id.
  * With **Move its backups too** (the default), the guest's backup sets, incremental chains
    included, are copied to the target's backup directory and removed from the source.
  * The old disks on the source are deleted once the guest runs on the target.
* **What doesn't move.**
  * Snapshots: delete them first. libvirt cannot move internal snapshots.
  * Incremental-backup bitmaps: the next backup is a full one.
  * Off-site copies stay in the source host's target; new ones go to the target host's.
* **Failures.** Until the guest runs on the target, a failure leaves it where it was and removes
  what was created on the target. A guest that was shut down for an offline move is started
  again. The owner and the admins are notified either way, and every migration is in the
  audit log.
* **Requirements.** Both hosts use a local libvirt URI (`qemu:///system` or `qemu:///session`) and
  `qemu-nbd` (in `qemu-utils` / `qemu-img`). sshd must allow stream-local forwarding, which is on
  by default (`AllowStreamLocalForwarding`). As with offline backups, the SSH user must be able to
  read and write the pool's disk files (root, or the owner of a session URI's files).
* **Not yet.** Shared storage (migrating without copying the disks), UEFI guests, and moving
  between providers.

### Maintenance mode and evacuation

Before patching or rebooting a KVM host, put it in **maintenance mode** with the
**Maintenance** button on Admin › KVM hosts (or the toggle in its edit form).

* A host in maintenance takes **no new guests, restores or migrations**. Its templates disappear
  from the catalog, and restoring or migrating onto it is refused with a clear message. The
  guests already there keep running.
* **Evacuate…** then moves every guest off the host, one at a time, together with its backups.
  Running guests move live and keep running; stopped guests are copied and stay stopped.
* Pick a target host, or leave it on **Automatic**: each guest goes to the enabled host, not in
  maintenance, with the most free memory that still fits it. The dialog first shows a plan with
  each guest, how it moves, where to, and anything that blocks it. A blocked guest (snapshots,
  UEFI, too little room) is skipped, and the others still move.
* Each guest is checked again just before it moves, because free memory and power state change
  while the host empties. Progress shows per guest. **Stop** lets the guest that is moving
  finish and skips the rest.
* While an evacuation runs, maintenance mode cannot be ended and the host cannot be removed.
  Editing the host does not interrupt it, unless you change how Nexus Forge connects to it.
* At the end the admins get one notification with the result, rather than one per guest. The
  guests' owners hear about their own guest as usual. Start, stop and finish are in the audit
  log (`kvm.host.evacuate*`), and so is switching maintenance on and off
  (`kvm.host.maintenance.on/off`).
* **End maintenance** returns the host to placement. Guests do not move back on their own.

### Known limits of Phase 1

* The template you pick decides the host; there is no automatic placement across KVM hosts yet.
* One NIC per guest, on the host's configured network or bridge. Static IPs/IPAM are not wired
  yet (same as Proxmox today).
* BIOS boot only (no UEFI/OVMF, Secure Boot or vTPM yet).
* Internal snapshots need qcow2 disks. Disks made by early builds are qcow2 v2 and cannot grow
  while they have snapshots; Nexus Forge says so and asks to delete the snapshots first.

## Roadmap

### Phase 2: data protection
Done: full and incremental KVM backups (live, suspend or stop), schedules, chain-aware keep-last
retention, off-site copies to S3-compatible storage, file-level restore, restore over the guest
or as a new guest, and one Backups page for Proxmox and KVM, with disaster-recovery restores of
deleted guests onto any host (see "Backups and restore" above).
Still to do:
* Off-site copies to S3-compatible object storage are done (see above). Still open: a second
  host over SSH as a target, and retention by age (keep-daily/weekly/monthly) as well as keep-last.
* File-level restore is done (see above). Still open: putting files back into a running guest
  directly (today they are downloaded).
* Proxmox: restoring an archive over the existing guest, and the off-site copy of vzdump
  archives (today that is Proxmox Backup Server's job).

### Phase 3: mobility
Done: live and offline migration between KVM hosts, with no credentials between the hosts (see
"Moving guests between KVM hosts" above), and host maintenance mode with evacuation (see
"Maintenance mode and evacuation").
Still to do:
* Migration without copying disks for hosts on shared storage, and of UEFI guests.
* Evacuation state is kept in memory: a backend restart while one runs leaves the move in
  progress to finish or fail on its own, and the rest is not resumed.
* Placement: pick the host by free RAM/CPU, team tags and anti-affinity when the template image
  exists on several hosts (template replication between hosts).
* Cross-provider import: Proxmox → KVM and back through `qemu-img convert`.

### Phase 4: storage and networking
* Pool management from the UI: directory, LVM-thin, ZFS, NFS, iSCSI, Ceph RBD.
* Linux bridges, VLAN-tagged interfaces, Open vSwitch; several NICs per guest.
* IPAM-backed static addresses and DHCP reservations (shared with Proxmox).
* SDN-lite: VXLAN zones between hosts.

### Phase 5: high availability and clusters
* Host heartbeats with fencing hooks (IPMI/Redfish).
* Automatic restart of guests on another host when they use shared storage.
* A DRS-style rebalancer, affinity and anti-affinity rules.

### Phase 6: guest features
* UEFI (OVMF), Secure Boot and vTPM.
* Per-guest firewall through libvirt `nwfilter`.
* PCI/GPU and USB passthrough; vGPU profiles.
* An image library that downloads and verifies distro cloud images into a pool or Proxmox
  storage; OVA/VMDK/VHDX import.
* Serial console in the browser (xterm over `virsh console`).

## Suggested improvements beyond KVM (ranked)

1. **Encrypt secrets at rest.** SSH keys (KVM hosts, Docker hosts, Ansible), API tokens and TLS
   keys are stored in plain text in PostgreSQL. Encrypt them with AES-256-GCM under a
   `NEXUS_FORGE_SECRET_KEY` from the environment, with a one-time re-encryption on upgrade.
2. **Versioned migrations.** Replace `prisma db push` with `prisma migrate deploy`. Nexus Forge
   now refuses data-losing pushes by default (`PRISMA_ACCEPT_DATA_LOSS=false`) and runs a small
   pre-schema migration step, but real migration files make every upgrade reviewable.
3. **Pin guest host keys too.** The guest SSH runner (Ansible, app installs, terminal) accepts
   any host key. Record the key on first contact, as the KVM provider does for hypervisors.
4. **Tests in CI.** `npm test` in `backend/` runs the new provider unit tests; add it to the
   release workflow, plus a libvirt job (`test:///default` driver, or nested KVM on a
   self-hosted runner) that provisions and deletes a guest.
5. **A public API.** Publish an OpenAPI description of the token-authenticated API, then an
   OpenTofu/Terraform provider and an Ansible collection on top of it.
6. **Observability.** A Prometheus `/metrics` endpoint (guests by state and provider, job
   durations, host capacity, quota use) and ready-made Grafana dashboards, deployable with the
   existing `prometheus-stack` app.
7. **Power schedules.** Stop development VMs at night and on weekends (alongside the expiry
   enforcer), with a per-team calendar.
8. **More providers through the same contract.** Incus/LXD (VMs and system containers) is the
   closest fit; VMware vSphere and Nutanix as import sources.
