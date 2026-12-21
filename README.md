<p align="center">
    <a href="https://docs.bergd.example.com">
        <img src="docs/public/favicon.svg" alt="bergd-api" width="96">
    </a>
    <br>
    <b>bergd-api</b>
</p>
<p align="center">
    Build transfers, quotes, balances, and verification for Telebirr and Commercial Bank of Ethiopia.
    <br>
    <a href="https://docs.bergd.example.com">Documentation</a>
    ·
    <a href="https://docs.bergd.example.com/introduction">Quick Start</a>
    ·
    <a href="https://docs.bergd.example.com/reference/api/balance">API Reference</a>
</p>

> **Note:** Full guides, endpoint references, and examples live in the [documentation](https://docs.bergd.example.com).

```bash
curl -s -X POST http://localhost:3889/api/money/send \
  -H "Authorization: Bearer bgd_live_..." \
  -H "Content-Type: application/json" \
  -d '{"to": "0987654321", "amount": "250.00", "note": "Lunch share"}'
```

### Key Features

- **Zero-dependency:** Runs on Node.js `>= 20` with no external runtime packages.
- **Unified REST:** One API for Telebirr and Commercial Bank of Ethiopia (CBE) with automatic destination routing.
- **Isolated tokens:** One scoped `bgd_...` Bearer token per bank account with per-token sessions.
- **Encrypted custody:** Telebirr PINs are stored encrypted at rest with AES-256-GCM and HKDF-SHA256.
- **Complete toolkit:** Balance checks, quotes, P2P/A2A transfers, EthSwitch interbank transfers, receipt verification, and history.

### Quick Start

```bash
npm run auth   # Connect Telebirr / CBE accounts and issue a bgd_... token
npm start      # Start the REST server on http://127.0.0.1:3889
```

For full setup instructions, authentication flows, and all endpoints, see the [documentation](https://docs.bergd.example.com) (or run `npm run docs` locally).

> **Caution:** Unofficial live-banking integration provided as-is. You cannot use the same Telebirr or CBE account in the official mobile app while it is connected here; use a separate account for API access.

### License

[MIT](LICENSE)
