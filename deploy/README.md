# Nexus Forge (Nexus Forge)

A self-service portal for Proxmox VE: users request virtual machines and applications from a
catalog, approvers sign off, and Nexus Forge provisions them (cloud-init or Ansible), with
ServiceNow, n8n, OIDC single sign-on and an AI assistant as options.

This branch (`main`) is the **release**: only what is needed to run the published image,
written by CI from the `development` branch. Source code, Dockerfile and design notes are on
[`development`](https://github.com/thrinadsanjay/ForgeCloud/tree/development).

## Requirements

* Docker Engine with the Compose plugin (2.24 or later)
* A Proxmox VE host reachable from this machine (an API token is recommended)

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
connect Proxmox on the Settings page.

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
