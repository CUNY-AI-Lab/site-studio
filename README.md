# Site Studio

Site Studio is the smallest useful AI site builder for CUNY academics and
researchers: describe a site, let the agent edit static files, preview the
result, and publish it.

## Architecture

There are two product packages and one deployed Worker:

```text
packages/
├── app/       Cloudflare Worker, Hono API, SiteBuilderAgent, preview and publish serving
└── frontend/  SvelteKit 5 dashboard and editor, built into the app Worker assets
```

The app stores project files and metadata in R2, small coordination records in
KV, and chat/mutation state in Durable Objects. `SiteBuilderAgent` extends
Cloudflare's `AIChatAgent`; `@cloudflare/codemode` runs project operations in a
sandboxed Dynamic Worker. Preview and published content are served by the app
itself. There is no publisher service, release manifest, copied publish tree,
deployment matrix, or general compatibility routing layer. The only legacy
route is the receipt-bound operator recovery redirect described below.

Publishing sets live project metadata to `published: true` and reserves the
project's durable `slug`. The single public shape is `/u/:handle/:slug/*`, where
the handle is chosen by the user. Internal CAIL subjects never appear in public
URLs. A separate owner mapping stores the handle while project metadata stores
the slug and publication state, not a full host URL; the API derives the
current link from `PUBLISHED_BASE_URL` at read time. Moving
the public mount therefore changes links without rewriting or republishing
projects. DNS and any redirects from the former mount remain deployment
responsibilities. Editing a published project changes its public bytes;
snapshots, not publish artifacts, provide content recovery.

## Identity and model access

Private product routes require `X-CAIL-Identity-JWT`, verified as RS256 against
the configured JWKS with the exact issuer and scalar audience
`cail:site-studio`. Identity headers count only when the request URL origin is
exactly `CAIL_CANONICAL_ORIGIN` (`https://tools.ailab.gc.cuny.edu`), the origin
Doorway uses for every request it forwards over its service binding. The same
Worker also answers at `https://site-studio-app.ailab-452.workers.dev`, where a
client can set any header; there, identity headers are ignored and the request
is anonymous. A missing or malformed `CAIL_CANONICAL_ORIGIN` rejects every
identity. The signed CAIL subject is preserved byte-for-byte as the
owner key. Email, display names, cookies, and caller-supplied identity headers
never select ownership.

When a browser session needs to sign in, Site Studio sends it to the protected
Site Studio page on the standalone CAIL Doorway at
`https://tools.ailab.gc.cuny.edu/site-studio/`; Doorway starts CUNY
sign-in and returns the browser to the current Site Studio page.

Model traffic goes directly from the app Worker to the CAIL Gateway through
`@ai-sdk/openai-compatible`, with `@cuny-ai-lab/cail-client` reading the
Gateway's error envelopes. Requests cross the private `GATEWAY` service binding
to the `cail-model-api` Worker's `GatewayInternal` entrypoint; they never use
the public internet. Their URLs still name the canonical
`https://tools.ailab.gc.cuny.edu/v1` API: the checked-in `CAIL_API_BASE` is
that origin, the shared client owns the `/v1` model and quota paths, and the
binding chooses the destination Worker. A deployment without the binding fails
closed with a setup error. Each turn uses the first tool-calling model the Gateway
recommends, read from its public catalog and remembered for five minutes, so a
change to the Gateway's recommended list arrives without a release. `CAIL_MODEL`
pins a model instead; it must be a canonical, prefix-free model ID. The Gateway owns provider selection and availability;
provider-native and `auto/` aliases are rejected.
The app forwards only the separately verified,
subject-bound gateway identity and stamps `X-CAIL-App: site-studio`. Site Studio
uses the project id as the Gateway session identifier; Gateway namespaces and
hashes it before provider egress. Site Studio has no provider keys and does not
impose an output-token or model-step cap. Billed model POSTs use `maxRetries: 0`
because an uncertain automatic retry can duplicate a paid execution.

The agent can read a supplied public page with `read_url` and inspect a
project-owned image with `inspect_image`. Page reading returns text and links;
it does not provide general web search, sign-in access, or page JavaScript
execution. Image inspection uses the first vision model the Gateway recommends,
or the `CAIL_IMAGE_CLASSIFIER` pin, through the same human Gateway quota and project session. The
primary coding model receives that observation, not an unsupported image input.
Uploaded PDF text is available through `extract_document_text`.

## One-time first-login import

Legacy data has one narrow import path. On a user's first successful verified
CAIL login, an old `site-studio-session` cookie may identify an unexpired R2
record at `sessions/:sessionId.json`. That server-owned record—not email or a
caller-supplied owner id—selects the anonymous `user_…` source namespace.

The import re-homes projects, files, snapshots, uploads, agent chat history,
published metadata, and any handle. A per-anonymous-owner Durable Object claim
prevents two subjects from absorbing the same namespace. Conditional writes,
stable imported-project stamps, and the owner mutation coordinator make retries
converge without duplicates. The subject's mutation coordinator reserves the
selected cookie before resolving its R2 session and contacting the
anonymous-owner coordinator; a later
request with another cookie or no cookie resumes that source rather than
replacing or closing it. A completed subject marker bypasses that queue.
Only after the copy and source retirement finish
does the app write the empty subject-keyed completion object
`imports/:subject` and delete the legacy cookie. If the first login has no
resolvable legacy source, the same empty record closes the import without
guessing a mapping.

Resumable legacy metadata migration drops any obsolete stored `publishedUrl`;
public links are derived from the configured `PUBLISHED_BASE_URL`.

An error returns a private retryable 503 and does not write completion or
clear the legacy cookie. A later login retries. Verified identity remains the
sole authentication source; there is no subject session cookie or subject
session KV record. After completion, the new subject store is authoritative.
The first-login path creates no dual-read, fallback, sync, migration window,
bulk job, forwarding pointer, or legacy public route; the separate operator
exception below is the only receipt-bound `/sites` redirect.

Import and project rename transfer chat history through the SDK's
`persistMessages` API. They do not start a new model turn.

This mechanism can import only a namespace whose legacy R2 session record is
still resolvable. Historical anonymous namespaces without that mapping cannot
be assigned through the browser flow. A separate private operator exception can
restore a hash-pinned backup after Admission uniquely matches an existing
canonical subject. The fixed manifest names every source object and the private
Site Studio receiver validates the complete disposable source before reusing
the same claim-once migration and owner mutation queues. It does not mint a
session, change `imports/:subject`, recover undeclared snapshots/uploads/chat,
or infer ownership from email or project content.

Operator recovery records a separate durable receipt before reporting success.
Retries with the same recovery id, target, and idempotency key resume or return
that receipt after the staged source has been retired. A published project may
receive one explicit compatibility alias at `/sites/:legacyOwner/:legacySlug/*`.
That alias resolves only while the recovery receipt is complete, the destination
still carries the matching import stamps, and the project remains published. It
redirects without caching to the current primary handle, or to a forward-only
recovery handle derived from the already-public legacy owner. The recovery
handle does not occupy the subject's user-chosen primary handle slot. Private
projects receive no alias. Remove
the alias when the verified surviving old link no longer needs compatibility.

## Routes

- `GET /api/health`
- `GET|POST /api/projects` and project file/upload/snapshot routes
- `GET /preview/:projectId/*`
- `GET|POST /api/handle`
- `POST /api/projects/:projectId/publish`
- `POST /api/projects/:projectId/unpublish`
- `ALL /api/agents/site-builder/:projectId`
- `GET /u/:handle/:slug/*`
- `GET /sites/:legacyOwner/:legacySlug/*` only for an explicit completed recovery alias

Publishing returns `409 handle_required` until the owner claims a handle.
Slashless public roots redirect to the trailing-slash form so relative assets
resolve beneath the site root. When public ingress mounts the Worker under the
path in `PUBLISHED_BASE_URL`, redirects and styled 404 home links retain that
path; loopback development remains rooted at `/`.

## Browser lifecycle ownership

The preview component owns one iframe navigation at a time. Authored pages run
under `Content-Security-Policy: sandbox allow-scripts` without
`allow-same-origin`, so they have an opaque origin even though the app Worker
serves their bytes. The Worker rewrites linked project resources with
short-lived, project-and-path-scoped preview capabilities; successful authored
JavaScript and font responses allow uncredentialed wildcard CORS so those
resources can load from the opaque document. A preview becomes ready only when
the active resolved child reports its matching navigation token. A failed or
stalled navigation remains retryable.

The browser download helper owns Blob URL cleanup. It removes the temporary
anchor immediately but delays URL revocation until the browser has had time to
commit the download; do not replace that with same-stack revocation.

The chat component and the maintained WebSocket transport jointly own a model
turn. Stop cancels the full server turn, suppresses its late frames and queued
continuations, and leaves a later request independent. Tools pass cancellation
to their active fetch/model request and check it before further storage effects.
An atomic mutation already dispatched to the owner coordinator may finish;
Stop is not a storage rollback. Switching projects retires the old client chat
instance so its delayed completion cannot change the new project's transcript.
An unexpected disconnect
reconnects with bounded backoff while the project remains active, refreshes the
CSRF token once per reconnect cycle, and resumes only a request still
owned by the same authenticated subject. A post-persistence commit or an
authenticated history read repairs a stream that ended before the saved turn
arrived. Responses from an older project, request generation, or superseded
history read cannot overwrite newer visible work.

Version-history create and restore are single-flight operations owned by the
history dialog. Ownership is taken before any pending editor save is awaited;
while one operation is pending, its create and restore controls stay disabled.
Snapshot-list responses are latest-wins so a slow response from an earlier open
or project cannot replace the current list.

## Local development

Use Bun throughout:

```bash
bun install
bun run dev
```

- Frontend: <http://localhost:5173>
- Worker: <http://localhost:8792>

The authored templates live in `packages/app/templates/`. App build, dev,
check, test, and predeploy commands regenerate the ignored
`packages/app/src/lib/template-content.ts` bundle before it is consumed. Edit
the authored templates, not the generated bundle.

Useful checks:

```bash
bun run check
bun run e2e:install
bun run e2e:local
bun run --cwd packages/app deploy --dry-run
```

`bun run e2e:install` downloads the Chromium revision pinned by the exact
`@playwright/test` dependency. GitHub Actions CI runs the same install with Linux
system dependencies through `bun run e2e:install:ci` before the browser gate.
Workers Builds downloads Chromium without privileged system package installation;
it downloads the missing Noble browser libraries into a temporary, non-root apt
tree and exposes them only to the browser journey.

`bun run e2e:local` builds the frontend, starts a real local Bun process with
the production Hono app, and uses the declared TypeScript Playwright runner to
create a project, exercise a real WebSocket chat/tool turn through a local
`SITE_BUILDER_AGENT` service-binding boundary, stop a held turn, recover with a
new turn, edit, upload, preview, version, restore, download, export, reload,
and delete. It uploads an actual PNG through the media dialog, checks decoded
image dimensions and exact download/archive bytes, then publishes and
unpublishes the project through the UI and checks the public response. The
browser asserts that authored HTML and nested JavaScript modules execute and
opens the exported ZIP to inspect the authored entries.
The process reads the checked-in Worker variables rather than supplying its
own upload limits. It uses deterministic in-memory R2/KV bindings so the product's
conditional CSRF/CAS paths remain active. These are test bindings, not native
R2 or Durable Objects; current Wrangler does support R2 conditional first-write
semantics, which can be checked separately in a native Worker. The local agent
implements the maintained chat wire protocol and persists messages before
emitting `site_studio_chat_committed`; it is not a native Durable Object and
does not call a model/provider. Its verified test subject has a completed-import
marker; the browser journey does not exercise anonymous account import or
durable action accounting. Native Cloudflare binding semantics, model
behavior, and provider quality remain separate checks. The test cleans up its
project before exiting.
The acceptance closes the code-editor overlay before opening Version history
because that overlay currently covers the dialog; this proves the sequential
path and does not claim simultaneous access or change product layering.

The remaining test suite contains unit, component, in-process route, and
Worker-boundary tests. Those labels are intentional: acceptance of authoring
or publishing requires a real browser and real Worker/resource boundary.

There is no signed-in check against production. The former `bun run e2e:live`
sent app and Gateway identity JWTs straight to the Worker's workers.dev address,
the same way a forged token would arrive. The Worker now ignores identity
headers there, so that script could no longer authenticate and was removed. The
release job's anonymous health, root, and 401 probes remain the production
evidence; a signed-in production check needs a real Doorway browser session.

`packages/app/.dev.vars` is gitignored. Deployment bindings and defaults are
declared in `packages/app/wrangler.jsonc`. Runtime configuration includes:

- `CAIL_IDENTITY_JWKS` (secret) and the canonical `CAIL_IDENTITY_ISSUER`
- `CAIL_CANONICAL_ORIGIN`, the exact Doorway origin on which identity headers
  count; to send identity headers to `wrangler dev` by hand, set it in
  `.dev.vars` to the local origin
- `CAIL_API_BASE`, and the optional `CAIL_MODEL` and `CAIL_IMAGE_CLASSIFIER` pins
- the `GATEWAY` service binding to `cail-model-api` (entrypoint
  `GatewayInternal`); under `wrangler dev` it reaches a Gateway only when a
  local `cail-model-api` dev session is running
- `PUBLISHED_BASE_URL`
- `CSRF_COOKIE_PATH=/site-studio`
- R2, KV, Worker Loader, and Durable Object bindings

Uploads use the same authenticated project API from chat, the file tree, and
Images. Accepted raster images are PNG, JPEG, GIF, and WebP, up to 10 MiB;
other supported files are limited to 32 MiB. Project thumbnails are PNGs up to
2 MiB and 4096 pixels per dimension. These are application size policies, not
Cloudflare's object-size limits. Request-body bounds include multipart framing.
File contents stream through the existing mutation coordinator to R2, rather
than being serialized into an RPC message alongside its metadata.
An upload never replaces an existing file: a name collision adds a numeric
suffix, with a conditional R2 write protecting the selected name.

Site Studio does not enforce an account/project storage quota or an upload-rate
ledger. The former upload-only policy did not cover other storage writes and
required values absent from production configuration. Model quotas remain
owned by the Gateway and are separate from storing files. Uploading a file
does not itself invoke a model; image inspection and chat do.

The production frontend build uses `PUBLIC_BASE_PATH=/site-studio`, and the
configured public base is `https://tools.ailab.gc.cuny.edu/site-studio`.

## CI and production deploy

Merges to `main` release after the repository checks and a live health check.
Site Studio has no separate checked-in staging Worker; local checks are not a
production preview.

The source-controlled build entrypoint and GitHub release receiver for the planned
Cloudflare Workers Builds migration, including the exact dashboard settings and
the current release-order limitation, are documented in
[docs/workers-builds.md](docs/workers-builds.md). After the documented repository
variable enables the cutover, Workers Builds owns the main gate while GitHub
Actions retains pull-request checks and the serialized production release.

See [docs/security-and-recovery.md](docs/security-and-recovery.md) for the
remaining trust and recovery boundaries.

## License

Copyright © 2025–2026 CUNY AI Lab, The Graduate Center, City University of New York.

This software is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE) (AGPL-3.0-or-later). You may use, study, change, and share it, including for commercial purposes. If you distribute a modified version, or run one as a network service that other people use, you must make its complete source code available to them under the same license.

This license applies to every version of this repository, including earlier commits. Copies obtained before November 10, 2026 under the MIT License may still be used under that license, because earlier license grants cannot be withdrawn. Third-party components keep their own licenses: `tools/oxlint/anti-slop/` is vendored under its own license (see its `LICENSE`).

Questions about licensing: [ailab@gc.cuny.edu](mailto:ailab@gc.cuny.edu). See CAIL's [licensing page](https://ailab.gc.cuny.edu/license/).
