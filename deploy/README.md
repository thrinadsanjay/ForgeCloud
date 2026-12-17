# Nexus Forge

A self-service private-cloud portal for Proxmox VE and KVM/libvirt hosts: users request virtual machines and applications from a
catalog, approvers sign off, and Nexus Forge provisions them (cloud-init or Ansible), with
ServiceNow, n8n, OIDC single sign-on and an AI assistant as options.

This branch (`main`) is the **release**: only what is needed to run the published image,
written by CI from the `development` branch. Source code, Dockerfile and design notes are on
[`development`](https://github.com/thrinadsanjay/ForgeCloud/tree/development).

## Requirements

* Docker Engine with the Compose plugin (2.24 or later)
* At least one compute provider reachable from this machine:
  * a Proxmox VE host (an API token is recommended), and/or
  * a Linux KVM host with libvirt and `qemu-img`, reachable over SSH with a key (Admin → KVM hosts
    runs a pre-flight check and pins the host key on first contact)

## Install

```bash
git clone --depth 1 --branch main https://github.com/thrinadsanjay/ForgeCloud.git nexus-forge
cd nexus-forge
cp .env.example .env
sed -i "s/^DB_PASSWORD=.*/DB_PASSWORD=$(openssl rand -hex 24)/" .env
sed -i "s/^JWT_SECRET=.*/JWT_SECRET=$(openssl rand -hex 32)/" .env
sed -i "s/^NEXUS_FORGE_ADMIN_PASSWORD=.*/NEXUS_FORGE_ADMIN_PASSWORD=$(openssl rand -hex 12)/" .env
chmod 600 .env
docker compose up -d
```

Open `http://127.0.0.1:4100`, sign in as `admin` with `NEXUS_FORGE_ADMIN_PASSWORD` from `.env`, and
connect Proxmox on the Settings page or add a KVM host under Admin → KVM hosts.

## Settings

Required in `.env`: `DB_PASSWORD`, `JWT_SECRET`, `NEXUS_FORGE_ADMIN_PASSWORD`. `NEXUS_FORGE_BIND` and
`NEXUS_FORGE_PORT` set the published address (`127.0.0.1:4100` by default); to serve other computers,
put a reverse proxy with TLS in front, or set `NEXUS_FORGE_BIND=0.0.0.0` on a trusted network, and set
`NEXUS_FORGE_PUBLIC_URL`.

Everything else (Proxmox, ServiceNow, n8n, AI providers, OIDC, approval policy) can be set on the
Settings page, which stores it in PostgreSQL and takes precedence, or in `.env` with the names
listed in `.env.example`. Keep credentials such as `PROXMOX_TOKEN_SECRET` only in `.env` or in
Settings, never in `compose.yml`.

## Data and backups

All state is in the `nexus-forge-db` volume (PostgreSQL). Back it up with
`docker exec nexus-forge-db pg_dump -U nexus nexus_forge > nexus-forge.sql`.

## Upgrade

```bash
git pull
docker compose pull
docker compose up -d
```

Each commit on `main` pins the images by digest, so `git pull` decides exactly what runs.

## Upgrading from Forge (ForgeCloud)

Nexus Forge is the new name of Forge. The rename changed the compose project, container, volume,
image and environment variable names, so an existing Forge install moves over once, by hand. Run
these from the directory of the old install:

```bash
# 1. Dump the old database (old container, user and database names), then stop the old stack.
#    Its volume stays until you remove it, so you can go back.
docker exec forge-db pg_dump -U ssp --no-owner proxmox_ssp > forge.sql
docker compose down

# 2. Take the new release files and carry the settings over, renaming FORGE_* to NEXUS_FORGE_*.
git pull
sed -i -E 's/^(ANSIBLE_(REMOVE_)?)FORGE_/\1NEXUS_FORGE_/; s/^FORGE_/NEXUS_FORGE_/' .env

# 3. Start the new database, load the dump into it, then start Nexus Forge.
docker compose up -d --wait db
docker exec -i nexus-forge-db psql -q -U nexus nexus_forge < forge.sql
docker compose up -d
```

On first start Nexus Forge converts the resource ownership and expiry keys to text (KVM guests
are keyed by `kvm:<host>:<uuid>`) and renames the stored `ANSIBLE_FORGE_*` and `FORGE_PUBLIC_URL`
settings. Things that also changed: outgoing webhooks send `X-Nexus-Forge-*` headers instead of
`X-Forge-*`; the image is `ghcr.io/thrinadsanjay/nexus-forge`. Kubernetes labels (`forge.io/*`)
and the k3s `managed-by=forge` marker stay as they are, so existing clusters keep working. When
everything checks out, remove the old volume with `docker volume rm forge_forge-db`.
