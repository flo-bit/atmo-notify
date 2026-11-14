# atmo-pub

Notifications for a single app, running inside that app's own Worker.

- [`packages/notify`](packages/notify) — `@atmo-dev/notify`: a postbox, per-category preferences, a
  retrying delivery queue and web push.
- [`apps/example`](apps/example) — a SvelteKit app using all of it.

This is the single-app counterpart to the hosted relay in `16-atmo-pub`. There are no grants,
sender identities or cross-app permissions: the app notifies its own users.

## Development

```sh
pnpm install
pnpm build   # the example consumes the built package
pnpm test
pnpm check
```

Run the example:

```sh
cd apps/example
pnpm run setup   # writes local VAPID keys to .dev.vars and creates the local D1 tables
pnpm dev
```

Open http://localhost:5173, turn push on and send a sample. `localhost` counts as a secure
context, so push works without HTTPS. On iOS, web push only works once the site is added to the
home screen.

Nothing here is published or deployed yet.
