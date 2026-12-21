# Contributing

No dependencies and no build step: Node.js 20.6+ and the three `.mjs` files.

```bash
npm run check   # syntax check
npm test        # mocked unit + gateway tests (no Laravel needed)
```

The real-world smoke test needs a Laravel app with `laravel/boost` installed:

```bash
node test/smoke.mjs ~/Sites/my-app
node test/smoke.mjs ~/Sites/my-app ~/Sites/other-app
node test/smoke.mjs ssh://alfred/repos/my-app
```

Guidelines:

- Keep the proxy dependency-free and stdout JSON-RPC-only.
- Add a regression test for every protocol or lifecycle fix.
- Do not commit generated files, credentials or `.env` files.
- Keep README behavior claims in sync with the code.
