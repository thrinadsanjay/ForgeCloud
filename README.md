# Nexus Forge

Self-service portal — **Nexus Forge**.

## Docs

- [Catalog & SSO admin guide](docs/admin-catalog-guide.md) — Packages, App roles, Hostname sync, OIDC presets, and validation rules.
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
