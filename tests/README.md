# Local UI tests

`mock-server.mjs` serves `index.html` with a fake `config.js` and an **in-memory mock** of the
`hanhansa-api` / `hanhansa-ocr` functions (see `docs/BACKEND_V6_CONTRACT.md`). Nothing here is deployed:
the GitHub Pages workflow only publishes `index.html` and `vendor/`.

```bash
npm i playwright jsqr       # once, in a scratch folder or globally
npx playwright install chromium
node tests/mock-server.mjs 8787 &
node tests/e2e.mjs http://127.0.0.1:8787/ node_modules/jsqr/dist/jsQR.js ./shots
```

Set `MOCK_CODE_DIGITS=4` on the mock server to test 4-digit room codes.
