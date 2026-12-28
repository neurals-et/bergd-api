# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0-beta.2] - 2026-12-28

### Added
- **CBE Raw Gateway Pass-Through (`POST /api/cbe/raw`)**: Added [`CbeClient.raw`](src/providers/cbe/client.js) and `POST /api/cbe/raw` (requires explicit `raw` scope), supporting `v1/*` paths with `GET`, `POST`, `PUT`, `DELETE`, or `PATCH`, query parameters, optional JSON body, and `twoFactor` toggle.
- **Explicit `raw` Key Generation Preset (`bergd-auth`)**: Added Preset `5. Full + raw` (`read, send, receive, bank, raw`) alongside `6. Custom` in interactive onboarding while keeping `1. Full access` (`read, send, receive, bank`) free of `raw` by default.
- **Raw Gateway Reference & Auth Docs**: Added `docs/src/content/docs/reference/api/raw.mdx` covering both `/api/cbe/raw` and `/api/telebirr/raw`, updated key generation instructions (`authenticate.mdx`), error codes (`BAD_ENDPOINT`, `BAD_METHOD` in `response.mdx`), security notes, and provider matrix.
- **Unit & Integration Coverage**: Added tests for `CbeClient.raw()` validation/forwarding and `/api/cbe/raw` + `/api/telebirr/raw` scope enforcement.

### Changed
- Updated docs site URL to `https://bergd-api.vercel.app`, improved mobile responsive layout across landing and docs pages, added Vercel Web Analytics, and pinned Node 22 for Astro 7 CI builds.

## [0.1.0-beta.1] - 2026-12-22

First public beta release of `bergd-api` — a zero-dependency Node.js REST gateway for Ethiopian banking and mobile money (**Telebirr** and **Commercial Bank of Ethiopia (CBE)**).

### Added
- **Unified Multi-Provider REST API**: Shared routes (`/api/balance`, `/api/money/quote`, `/api/money/send`, `/api/money/bank/send`, `/api/money/receive`, `/api/money/verify`, `/api/banks`, `/api/banks/verify`, `/api/history`, `/api/history/:id`) with automatic destination routing.
- **Provider Namespaces**: Full `/api/telebirr/*` and `/api/cbe/*` session, lookup, transfer, and receipt endpoints.
- **1 Token = 1 Bank Account Isolation**: Scoped caller tokens (`bgd_...`) verified in constant time via SHA-256 hashes, binding isolated provider sessions per token.
- **AES-256-GCM Encrypted PIN Custody**: Optional Telebirr wallet PIN encryption at rest using HKDF-SHA256 derived from the caller token and optional `BERGD_WALLET_SECRET`.
- **Interactive Setup & Key CLI (`bergd-auth` / `npm run auth`)**: Account onboarding, scope presets, key listing (`--list`), revocation/deletion (`--delete`, `--prune-revoked`), and stale key cleanup (`--prune`).
- **CLI & Runtime Version Discovery**: Single-source SemVer versioning exposed via `--version` / `-v` (`bergd-api` and `bergd-auth`), `GET /`, and `GET /health`.
- **Documentation Site (`docs/`)**: Astro Starlight developer documentation covering authentication, money flows, security model, error codes, and self-hosting.

[Unreleased]: https://github.com/neurals-et/bergd-api/compare/v0.1.0-beta.2...HEAD
[0.1.0-beta.2]: https://github.com/neurals-et/bergd-api/compare/v0.1.0-beta.1...v0.1.0-beta.2
[0.1.0-beta.1]: https://github.com/neurals-et/bergd-api/releases/tag/v0.1.0-beta.1
