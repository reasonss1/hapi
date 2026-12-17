# Local integration of upstream v0.37.3

The integration merges upstream tag `v0.37.3` (`12f090e00`) into
`internal-v0.36.11` (`74b8c717`). The internal history starts at a source
snapshot. The three-way merge used upstream `v0.36.5` as its explicit base.

- The shared Codex runtime keeps managed model sources and the plugin MCP
  proxy. It requests tool discovery guidance only when it loads MCP plugins.
- To Do task and planning reservations use a separate argument after the
  Claude resume boundary and session group leader. Both To Do and scratchlist
  caches refresh when the Web client reconnects without a replay.
- Runner enrollment retains the workspace override migration and rollback
  from 0.36.11, alongside managed agent updates and device latency checks.

## Baseline provenance

The previous integration combined upstream tag `v0.36.5` (`590a9533c`) with the local
management baseline `3a5eda58d9992af30f2651043cf31abcccde0e7f` and the frozen
MCP/Skill deployment patch from 2026-11-20. The complete patch SHA-256 is
`8ec287a9395b916f01e8a39d9d744b4170b6f47b8217e50e8abba25671379540`.
The plugin handoff identifies its originating PR as
`reasonss1/hapi-plugins#1` (`bfd169b8aa09f7c4c45cb3833d349ad251e566ea`);
the integration uses the complete frozen files, including deployment fixes.

Local behavior retained:

- Historical/offline device management and scoped, confirmed device cleanup.
- Agent version inspection, isolated managed updates and managed launches.
- Translated confirmation controls and stable answer wire values.
- Opt-in MCP configuration and Skill installation through authenticated,
  namespace-scoped Hub-to-Runner RPC, including Codex and Claude injection.
- Codex model catalog loading and cache invalidation. The machine's external
  API synchronization timer and Codex configuration remain separate from this
  source release and must be preserved during executable upgrades.
- A deployment-provided corresponding-source link at `/hapi-local-source.tar.gz`.

Integration fixes:

- Preserve both local management/plugin exports and upstream Passkey/branch APIs.
- Deduplicate the equivalent upstream and local Passkey initialization fix.
- Prevent conversation branches from bypassing device cleanup locks, including
  after asynchronous model discovery; cover both races with regression tests.
- Keep the process-wide Hub test configuration directory alive until process
  exit so later test files can use the shared singleton.

## Build

Use Bun 1.4.4 with the checked-in lockfile. The distributed source bundle also
includes the Linux x64 tunwg build input and its license. Other targets can use
`bun run download:tunwg` before compiling.

```sh
bun install --frozen-lockfile --ignore-scripts
bun typecheck
bun run test
bun run gen:fixtures
bun run build:web
bun run --cwd hub generate:embedded-web-assets
bun run --cwd cli scripts/build-executable.ts --with-web-assets --target bun-linux-x64-baseline
```

The output is `cli/dist-exe/bun-linux-x64-baseline/hapi`. The deployment manifest
records the full integrated source commit, binary hash and source archive hash.
Generated web assets, dependency trees, deployment credentials, databases and
conversation content are not source inputs and are excluded from the archive.

## Database migration and rollback

The Hub migrates SQLite schema 36 to 39. Before activation, stop writes,
make a consistent backup with the SQLite backup API and verify the backup
with `PRAGMA quick_check`. Keep the previous executable and service configuration
alongside the backup. Test the migration on a copy before switching traffic.

The 0.36.11 Hub rejects schema 39. For rollback, stop the new Hub, retain
the migrated database and its WAL for reconciliation, and restore the verified
schema 36 backup into a clean database path with the previous Hub configuration.
Writes made after the backup require separate reconciliation. Changing only
`user_version` cannot undo the migration.
