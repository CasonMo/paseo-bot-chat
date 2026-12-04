# AGENTS.md

Working rules for contributors and coding agents in this repository. Bot Chat is a local,
source-installed Paseo plugin with an owner-managed registry listing. Registry releases
happen only when the owner explicitly asks. The registry rules below are the reference for
how a Paseo plugin must be built, reviewed and released.

## References

- Plugin quickstart: https://paseo.sh/docs/plugins
- Plugin reference: https://paseo.sh/docs/plugins/reference
- Paseo MCP reference: https://paseo.sh/docs/mcp
- Publishing guide: https://paseo.sh/docs/plugins/publishing
- Registry review policy: https://github.com/getpaseo/plugins/blob/main/REVIEW.md

## Compliance

- Keep the standard plugin layout: `paseo-plugin.json`, `index.client.tsx`,
  `index.server.ts`, `client/`, `server/`, `shared/`, with a committed lockfile.
- Manifest paths are relative, use forward slashes, and must not contain `..`
  segments. Keep `requirements.paseo` accurate and the listed entry files present.
- Follow the plugin SDK contracts: client code must not reach into daemon-only
  APIs, and daemon code must not depend on the UI. Keep RPC contracts
  schema-validated.
- Dependencies stay minimal and resolve through the committed lockfile. Any build or
  lifecycle script must have an understandable purpose and no hidden side effects.
- Paseo supplies React, React Native, TanStack Query and Zod at runtime; do not
  bundle them into the client.
- Registry review reads the pinned artifact without executing it; everything needed
  to understand the plugin must be inside this repository. Bot Chat is installed
  from this directory, so the same rule applies locally: no hidden generated state.

## Security

- Never print, echo, log, quote or commit credentials, tokens, cookies, personal
  access keys or real user identifiers. Logs are readable by connected users. Test
  presence only, for example `test -n "$TOKEN"`.
- Bot settings and memory live on the Paseo host under
  `~/.paseo/plugin-data/paseo-bot-chat` and `~/.paseo/plugin-settings/paseo-bot-chat`.
  Credentials for connected apps and MCP servers stay in the host stores; the
  client only receives masked values.
- Reads by default. Comments, sends, deletes, mode changes and every other write
  require an explicit user gesture; destructive actions show a visible confirmation.
- No telemetry, no hidden network calls, no `eval` of dynamic or remote code, and no
  shell whose command is built from external data. Document every network destination
  and data flow in `OVERVIEW.md`.
- The plugin runs trusted and unsandboxed; keep it that way on purpose.
- Bot Chat may import data from the sibling `paseo-bots` installation, but only on
  an explicit user action and without modifying the source installation.

## Data sanitization

- Committed fixtures, examples, documentation and commit messages use obvious
  placeholders (`<bot-id>`, `<token>`, `example.com`, `12345678`), never real names,
  account handles, workspace or item IDs, tokens, cookies, internal hostnames or
  customer data.
- Do not commit screenshots or media containing real workspace data. Listing media
  and visual assets must be synthetic renderings or the approved design files in
  `assets/`; never capture a real workspace.
- Internationalization: every user-facing string goes through `t()` in
  `client/i18n.tsx`. New UI text adds the Chinese entry there and keeps
  `{{placeholders}}` identical between languages. The UI follows Paseo's app
  language: English and Chinese (`zh`, `zh-CN`), other locales fall back to English.
- Module-level tables store translation keys and call `t()` at render or read time;
  import-time evaluation runs before the translation runtime binds and would freeze
  keys or locale.

## Code safety

- Reads by default; mutations hang off a user gesture and a visible confirmation.
- Validate and clamp external input with Zod at RPC and file boundaries.
- Keep error messages useful without echoing credentials or raw request bodies.
- When behavior or data access changes, update `OVERVIEW.md` in the same change.
- Every non-trivial branch or parser leaves a small test or an assert-based
  self-check.

## Keeping docs in sync

Feature changes update the user-facing documents in the same change:

- `README.md`: feature list, setup and usage.
- `OVERVIEW.md`: capabilities, settings, permissions and data access.
- `paseo-plugin.json`: description, media, icon and requirements.

A release is not ready while these documents still describe older behavior.

## Local development

Bot Chat is developed and installed from this directory with
`paseo plugin install "$PWD"` and `paseo plugin reload paseo-bot-chat`.

- Do not `npm publish`.
- Submit registry updates only when the owner explicitly asks.
- Do not push to a public remote unless the owner explicitly asks.

Before declaring a change ready:

- `npm run typecheck` passes.
- `npm test` passes.
- Grep the change for secrets and real identifiers; confirm none.
- README, OVERVIEW and the manifest describe the same behavior.
- Bump `package.json` and `shared/version.ts` together when cutting a local version.
- For visual changes, use the approved design assets in `assets/`; never use a
  screenshot containing real workspace data.

## Publishing (only if the owner asks)

The registry pins one exact commit, and that pinned artifact is what users install.

1. Push the finished change only after the checklist above passes.
2. Request the update in the registry: open a submission issue naming the desired
   commit, or propose the new commit in the existing record with a hand-edited pull
   request. Git updates are manual.
3. The reviewer verifies the pinned commit, runs the trusted registry validation,
   and merges. Approved listings appear on paseo.sh/plugins; no tag is required.
4. After merge, confirm the listing installs the new pin.
