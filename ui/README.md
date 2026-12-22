# company-os ui

The dashboard: what your brain knows, what your live sources say right now, and what is waiting for you in the inbox. Nuxt 4 + Tailwind, no other dependencies. Every source call happens in a server route, so no key ever reaches the browser.

```bash
cd ui && npm install
COMPANY_OS_ROOT=/path/to/your/vault npm run dev     # http://localhost:4320
```

Or as a job: add `{ "name": "ui", "title": "Dashboard", "run": "cd ui && npx nuxt dev --port 4321", "service": true }` to `jobs` and run `company-os jobs install`.

## It mirrors your config

There is no fixed set of panels. A panel is a file in `app/components/panels/`, and the overview renders the list in `ui.panels`. Leave that key out and the list follows your live connector *kinds*: a `finance` connector gives a finance panel, no `mail` connector means no mail panel. `/status` lists every connector and job with its state — that page *is* the module overview. Turning something off is one line in the config.

Adding a panel, a connector, a check or a job: [../docs/extending.md](../docs/extending.md).

Pages: `/` overview, `/inbox` answer and approve (`/inbox?triage=1`: one yes/no card at a time), `/activity` what ran, `/status` connectors and jobs.

## Making it yours

`ui.title`, `ui.logo`, `ui.nav`, `ui.panels` and `ui.links` (panel api → external url, e.g. `"finance": "https://…"`) in the config cover the small stuff. For real changes, use it as a Nuxt layer:

```ts
// my-dashboard/nuxt.config.ts
export default defineNuxtConfig({ extends: ["../company-os/ui"] })
```

Then add your own pages under `app/pages/`, override a component by giving yours the same name, and put your fonts and colours in your own `main.css`. Your private routes (an accounting API, a mail draft flow) live in your layer, not in this repo.

Only the dashboard's own pages can send a request that changes something, and that covers the routes in your layer too. Scripts on your machine are not affected. If another page has to call one of your routes, list it in the config, `"crossSitePaths": ["/api/open-space"]` under `ui`, and check the caller in that route.

The interface language is English; `language` in the config sets the language your agents *answer* in.
