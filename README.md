# Nexus Forge

Self-service private-cloud portal — **Nexus Forge** (formerly Forge / ForgeCloud). Users request
virtual machines and applications from a catalog; Nexus Forge provisions them on **Proxmox VE** or
on plain **KVM/QEMU hosts through libvirt over SSH**, with approvals, quotas, expiry, snapshots, a
browser console, cloud-init and Ansible.

## Docs

- [Catalog & SSO admin guide](docs/admin-catalog-guide.md) — Packages, App roles, Hostname sync, OIDC presets, and validation rules.
- [KVM/libvirt provider and roadmap](docs/roadmap-kvm-parity.md) — what the KVM provider does today, how to
  prepare a host, and the phased plan towards Proxmox-level features.
- Design notes under `docs/superpowers/specs/` (application package roles, Ansible bootstrap).

## Quick start

See `docker-compose.yml` and `.env.example`. Default UI: `http://localhost:4100`.

## Releases

`development` holds the code; `main` holds only the release (`compose.yml`, `.env.example`,
`README.md`, `LICENSE`), written by `.github/workflows/release.yml`:

* every push to `development` runs `sh ./build.sh --artifacts-only`, builds
  `ghcr.io/thrinadsanjay/nexus-forge` (`:sha-<commit>`, `:edge`), then rewrites `main` from
  `deploy/` with the image pinned by digest;
* a tag `vX.Y.Z` on `development` also tags the image `X.Y.Z` and `X.Y`.

Edit the release files in `deploy/`, never on `main`. `deploy/render-release.py` renders and
checks them (images pinned by digest, no build, no Docker socket, data in named volumes); the job
summary prints the NexusOS handoff block from `deploy/nexusos.yml`. The release requires
`DB_PASSWORD`, `JWT_SECRET` and `NEXUS_FORGE_ADMIN_PASSWORD` (no built-in defaults) and publishes on
`127.0.0.1` unless `NEXUS_FORGE_BIND` says otherwise.

One-time setup: after the first run, make the package public (GitHub → Packages →
`nexus-forge` → Package settings → Change visibility → Public) so it can be pulled without
signing in, and allow the workflow to push to `main` if `main` is protected.
