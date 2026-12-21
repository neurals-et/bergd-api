# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/neurals-et/bergd-api/compare/v0.1.0-beta.1...HEAD
[0.1.0-beta.1]: https://github.com/neurals-et/bergd-api/releases/tag/v0.1.0-beta.1
