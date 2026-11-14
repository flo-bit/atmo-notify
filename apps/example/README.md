# notify example

A SvelteKit app on Cloudflare Workers using `@atmo-dev/notify`: a postbox, a push toggle,
per-category preferences and buttons that send sample notifications to a fixed demo account.

```sh
pnpm --filter @atmo-dev/notify build   # once
pnpm run setup                         # local VAPID keys + local D1 tables
pnpm dev
```

| Where | What |
|---|---|
| `src/lib/server/notify.ts` | categories and the web push channel |
| `src/routes/api/notify/[...path]/+server.ts` | the HTTP API |
| `src/service-worker.ts` | shows pushes, opens their link |
| `src/routes/+page.svelte` | postbox, push toggle, preferences |
| `src/hooks.server.ts` | the demo identity; a real app uses its session |

Bindings: D1 `DB`; variable `VAPID_SUBJECT`; secrets `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_JWK`
(`.dev.vars` locally). It has no cron trigger, so retries and scheduled sends would not run when
deployed as is; see the package README.
