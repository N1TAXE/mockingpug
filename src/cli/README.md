# mockingpug CLI

Command reference for `mockingpug`'s CLI. Every command operates on
`process.cwd()`, there's no `--dir <path>` flag; run it from your project
root, same as `npm` or `git`.

## Install

```bash
npm install -D mockingpug
npx mpug <command>
```

(Or install globally / add an npm script, `npx` works either way.) The
binary is also registered as `mockingpug`, so `npx mockingpug <command>`
still works if you prefer the full name.

Every example below uses `npx mpug <command>`; substitute your package
manager's own one-off-execute command if you're not on npm — same
`<command>`/flags either way, verified in CI against every manager listed:

| Package manager | Install | Run |
|---|---|---|
| npm | `npm install -D mockingpug` | `npx mpug <command>` |
| pnpm | `pnpm add -D mockingpug` | `pnpm exec mpug <command>` (or `pnpm dlx mockingpug <command>` for a one-off run with nothing installed) |
| yarn (berry) | `yarn add -D mockingpug` | `yarn exec mpug <command>` (or `yarn dlx mockingpug <command>` for a one-off run with nothing installed) |
| bun | `bun add -D mockingpug` | `bunx mpug <command>` |
| deno | `deno add npm:mockingpug` | `deno run -A npm:mockingpug <command>` (needs `-A`/broad permissions: the CLI reads/writes `mock/`, `.mockingpug/`, and `mock.config.js`) |

Until the package is installed, use its full name: `npx mockingpug <command>`.
The short `mpug` is only a command inside it, so without an install a package
manager looks for a different package called `mpug`.

`pnpm dlx`/`yarn dlx`/plain `npx` without a prior install all fetch fresh
from the registry each time rather than using a project-local install —
fine for a quick one-off `doctor` check, but slower and not what you want
in a script that runs on every `dev`/`build`; install as a dev dependency
first for those.

## 1. `init`

```bash
npx mpug init
```

Scaffolds `mock.config.js`, `mock/api/`, and `mock/data/` in the current
directory. Idempotent and non-destructive:

- If `mock.config.js` already exists, it prints `already exists, nothing to
  do` and stops. It never overwrites your config.
- The config uses `export default` in projects with `"type": "module"` and in
  Deno, `module.exports` otherwise.
- An example schema (`mock/api/example/schema.json`) is only added if
  `mock/api/` is completely empty, so running `init` in a project that
  already has real schemas (like this repo's `mock/api/user`,
  `mock/api/blogpost`) won't clutter it.

It also detects which package manager your project uses (`package-lock.json`
→ npm, `pnpm-lock.yaml` → pnpm, `yarn.lock` → yarn, `bun.lockb`/`bun.lock` →
bun, `deno.lock`/`deno.json`/`deno.jsonc` → deno; defaults to npm if none of
these are present yet) and prints the next-step commands in that manager's
syntax, matching the table above — so you don't have to manually translate
`npx mpug doctor` into `pnpm exec mpug doctor` yourself.

## 2. `doctor`

```bash
npx mpug doctor
npx mpug doctor --strict
npx mpug doctor --assert-prod-safe <build-output-dir>
```

Validates every schema under `mock/api/**` **without touching the store**:
unknown generator types (with a "did you mean" suggestion on typos),
missing/malformed `amount`/`data`, broken `data.*` cross-entity references
(down to the field name), and unresolvable dependency cycles: a schema
`generate` would stop on fails here too. If `persist.adapter: 'file'`, it also
checks for orphaned entities: data left in `.mockingpug/db` whose schema no
longer exists. It also warns when an entity's `amount` or an `array[type].N`
exceeds `mock.config.js`'s `limits.maxAmount`/`limits.maxArrayDepth` (§below),
a DoS guard as much as a perf one, catching a schema that would generate
an unreasonably large amount of data before it ever runs. It also warns
about any `literal` record (§ below) missing a schema field, or with a
value of the wrong type for one — `literal` bypasses generation entirely,
so it's never structurally checked the way generated records are.

- Exit code `0` if everything's valid (orphans and limit overruns are only
  **warnings**, not failures, by default).
- `--strict` promotes those warnings to a hard failure (exit code `1`),
  meant for CI, so a schema silently removed without pruning its old data
  (or a schema that quietly grew past a sane `amount`) doesn't slip through.
- `--assert-prod-safe <dir>` greps a production build output directory
  (e.g. your Next.js `.next` or Vite `dist`) for markers that mean the mock
  layer leaked into it: `mockServiceWorker.js`, or a bundled reference to
  `mockingpug/dist/react`/`mockingpug/dist/next`. Always a hard failure
  (regardless of `--strict`) when found, meant as a CI gate right after
  your production build step. Best effort: it's a static grep, not a
  guarantee against a minified bundle hiding the reference.
  A missing directory, a directory with no build files in it, or a missing
  value also fails: the gate never passes without having checked something.
  Works together with `--json` (reported as `MP-PROD-001`).

## 3. `generate`

```bash
npx mpug generate
```

Loads your schemas and reconciles them into the configured store
(`persist.adapter`: `'file'` → `.mockingpug/db/*.json`, `'memory'` → nothing
persists past this process). Honors `persist.strategy`:

- `'always'` (default): compares each entity's current schema against what
  was previously generated and only regenerates what actually changed
  (`seed`, new/removed/changed fields, `amount` grown/shrunk). Unchanged entities
  are reported as `skipped`, not silently redone.
- `'fresh'`: wipes the store first, every run is a full regeneration.

Exit code `1` on a schema error (invalid JSON, unknown type, broken
reference, etc.). The message includes a stable error code (e.g.
`MP-SCHEMA-007`) and which file/field is at fault.

## 4. `reset`

```bash
npx mpug reset --yes
```

Wipes the store entirely. **Destructive and irreversible**, including any
manual mutations made while testing (`POST`/`PUT`/`DELETE` against a running
app). Refuses to run without `--yes`.

## 5. `prune`

```bash
npx mpug prune          # lists what would be deleted
npx mpug prune --yes    # actually deletes it
```

Deletes only orphaned entities (schema removed from `mock/api`, data still
sitting in the store); leaves everything else untouched. Also refuses
without `--yes`; without it, it lists which entities it found and exits `1`.

## 6. `types`

```bash
npx mpug types
```

Writes `.mockingpug/types/index.d.ts`: one `export interface` per entity,
mirroring its schema's `data` block (`crossRef` fields resolve to the target
entity's type or field type, custom dictionaries with all-primitive values
become a literal union, e.g. `role: "ADMIN" | "USER" | "MODER"`). Regenerate
it any time after changing `mock/api/**`; there's no watch mode, this is a
one-shot codegen step (add it to a `postinstall`/pre-dev script if you want
it automatic).

## 7. `docs`

```bash
npx mpug docs
```

Writes an API reference describing the REST surface every entity's mock
exposes — `GET`/`POST` on the collection, `GET`/`PUT`/`PATCH`/`DELETE` on
one record, every query parameter (pagination, `sort`, `q`/`searchFields`,
one optional filter param per schema field), and the response envelope
shape from `mock.config.js`'s `pagination` config:

- **`.mockingpug/docs/openapi.json`**: a standard OpenAPI 3.1 document.
  Import it into a real Swagger UI/Postman/Redocly if you want one of
  those.
- **`.mockingpug/docs/index.html`**: a dependency-free static page
  rendering the same spec — no `swagger-ui-dist`/Redoc pulled in, same
  reasoning that keeps `<MockDevtools>`'s own JSON viewer dependency-free.
  Opens directly off disk (`file://`), no server needed.

The devtools sub-API (`{baseUrl}/__mockingpug/*`) is not part of this
output — it's an internal channel, not part of the contract being mocked.
Regenerate after changing `mock/api/**`, same one-shot model as `types`.

Set `docs: { enabled: false }` in `mock.config.js` to skip this entirely
(writes nothing, reports itself disabled) — also hides `<MockDevtools>`'s
"API Docs" button and 404s its `{baseUrl}/__mockingpug/docs` route.
Defaults to `true`.

## 8. `migrate`

```bash
npx mpug migrate        # dry-run (prints the plan)
npx mpug migrate --yes  # apply
```

Converts a legacy project (one `mock/api/<entity>/schema.json` per entity =
table + implicit REST) to the split format: `mock/tables/<entity>.json` (data
only) + `mock/routes/<entity>.json` (the 6 endpoints reproducing the old CRUD —
`list`/`one` for the GETs, `mutation` for POST/PUT/PATCH/DELETE), then removes
each migrated `schema.json` and the folders left empty (your other files stay).
Two folders with the same entity name stop the command before it writes. A table `bypass` moves onto each endpoint. Skips
(with a warning) entities whose `tables/`/`routes/` files already exist, so
re-running is safe. Dry-run by default; `--yes` writes and deletes.

## Cloud sync: `login` / `link` / `pull`

Optional — mockingpug runs fully offline from local JSON. Cloud sync mirrors a
schema authored in [MockingPug Cloud](https://app.mockingpug.com) into the repo.
Cloud owns the schema; the local checkout mirrors it, plus local-only code
(custom generators, `handlers/`).

```bash
npx mpug login                        # device auth → token in ~/.config/mockingpug/auth.json
npx mpug link <projectId>             # link + first sync
npx mpug link <projectId> --no-push   # link only, don't upload local mocks
npx mpug pull                         # 1:1 mirror of the published version
```

- **`login`** — device auth; CI uses `MOCKINGPUG_TOKEN` (`mp_ci_…`, read-only)
  instead, which overrides the config token.
- **`link`** — writes `.mockingpug/project.json` (commit it). No local mocks →
  `pull`s the published version down. Local mocks present → **pushes** them to
  the project's *draft* (cloud merges), then you Publish in the editor and
  `pull`. `--no-push` links without uploading. Push needs an *edit schema*
  token (CI token → `CLOUD-FORBIDDEN`); a busy editor → `CLOUD-BUSY`.
- **`pull`** — mirrors the published version 1:1 into `mock/tables`,
  `mock/routes`, `mock/data`: writes what cloud has and **removes what it no
  longer has** (plus any legacy `mock/api/`). `handlers/`, custom generators
  and `mock.config.js` are out of scope. Refuses without `--yes` when it would
  overwrite/remove local files. `--watch` keeps syncing; `--version N` /
  `--project id` for CI. If a local push is still unpublished, `pull` holds off
  (nothing written) until you Publish — or `--force` to mirror the published
  version and discard the draft.

## `mock.config.js` reference

All fields are optional; this shows every default:

```js
module.exports = {
  dir: 'mock',                  // where mock/api and mock/data live, relative to cwd
  seed: 'mockingpug',            // deterministic generation seed
  baseUrl: '/api',               // used by mockingpug/react and mockingpug/next
  persist: {
    adapter: 'file',             // 'file' | 'memory'
    strategy: 'always',          // 'always' (reconcile) | 'fresh' (regenerate every run)
  },
  pagination: {
    strategy: 'page',            // 'page' | 'offset' | 'cursor' | false
    params: { page: 'page', limit: 'limit', offset: 'offset', cursor: 'cursor' },
    defaultLimit: 20,
    maxLimit: 100,
    envelope: true,               // true -> { data, meta } body; false -> raw array + X-* headers
  },
  limits: {
    maxAmount: 100_000,           // doctor warns (fails with --strict) above this per-entity `amount`
    maxArrayDepth: 3,             // doctor warns (fails with --strict) above this array[type].N
  },
  runtime: {
    errorRate: 0,                 // [0,1], fraction of requests synthetically failing with a 500
    delay: 0,                     // artificial latency (ms) added to every mock response
  },
  docs: {
    enabled: true,                 // mpug docs + <MockDevtools>'s "API Docs" button
  },
};
```

The syntax follows your project's module type, like any other `.js` file. Use
`module.exports = {...}` by default, and `export default {...}` if your
`package.json` has `"type": "module"` (Vite templates do) or you run the CLI
with Deno. The wrong one fails with `MP-CONFIG-007`. `mpug init` picks the right
one for you.

## Logs and errors

Every message is prefixed `[mockingpug]`; warnings are prefixed
`[mockingpug] warning:`. Errors carry a stable code (`MP-SCHEMA-*`,
`MP-CONFIG-*`, `MP-DEP-*`, `MP-STORE-*`, `MP-ROUTE-*`, and `CLOUD-*` for
sync) and, where relevant, the exact
file/field at fault plus a fix suggestion; these are meant to be readable
without cross-referencing this doc. Anything that reaches the CLI *without*
one of these codes is treated as a genuine bug in mockingpug itself, not a
project misconfiguration. It's printed with its full stack trace
(`unexpected internal error:`) instead of a clean one-liner, on purpose.
