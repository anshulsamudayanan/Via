# CLAUDE.md — working on VIA

Read `docs/ARCHITECTURE.md` and `docs/ROADMAP.md` first. Stage 1 is delivered in
checkpoints; do not build features from later checkpoints or stages early.

## Ground rules
- Real functionality only. No hardcoded example data presented as user data, no fabricated stats or AI output. Unbuilt features show an honest "coming soon" state.
- The normalized model (`services/pcb-engine/src/via_pcb/models`) is the contract between the engine and everything else. Never let vendor formats leak past an adapter. Additive changes bump the minor `SCHEMA_VERSION`; breaking changes bump the major.
- Don't claim to parse fields that aren't parsed. Update the support matrix in `docs/ENGINEERING.md` whenever adapter coverage changes.
- Security: authorization is enforced in the API service layer for every project-scoped read and write. Projects are private by default. Uploaded files are never executed and never sent to external services or used for VIA Learn without explicit consent.
- No new dependencies without a reason. Pin exact versions.
- No empty placeholder modules.

## Commands
```bash
.venv/bin/pytest -ra                               # Python tests; integration tests need VIA_TEST_* (see tests/conftest.py)
.venv/bin/ruff check . && .venv/bin/ruff format --check .
.venv/bin/mypy services/pcb-engine/src services/ai-engine/src services/eda-runner/src services/optimization/src apps/api/src
.venv/bin/python scripts/fetch_real_fixtures.py    # real KiCad and EAGLE boards (CC BY-SA, never commit them)
NODE_USE_ENV_PROXY=1 node scripts/fetch-fonts.mjs   # Array display font (ITF FFL: self-host only, never commit it)
pnpm lint && pnpm typecheck && pnpm test && pnpm build
pnpm --filter @via/web e2e                        # Playwright, needs the Compose stack running; --project=chromium for one browser only
docker compose config --quiet                      # after editing compose or .env.example
cd apps/api && alembic revision --autogenerate -m "..."   # review by hand; `alembic check` must pass
```

## Conventions
- Database: UUID PKs, timestamptz, VARCHAR+CHECK enums, deterministic constraint names. Every schema change ships with a migration; `tests/integration/test_migrations.py` enforces model/migration parity.
- API: everything under `/api/v1`; errors use the envelope in `via_api/errors.py`; project-scoped data returns 404 when the caller lacks access.
- Organization and project membership are independent; never infer project access from organization roles (see docs/DATABASE.md).
- Frontend: only semantic design tokens (`bg-surface`, `text-muted`, `glass-regular`...), never raw colours. Follow docs/DESIGN_SYSTEM.md ("Liquid Glass"): purple `accent` only for primary action, active and selected states, focus and finding highlights; `Panel`/`LiquidGlass` for regions within the blur budget; third-party components are vendored verbatim with marked edits only; no glows, colour washes or uppercase tracked labels; `Mono` only for engineering identifiers; text on glass must keep 4.5:1. Browser code talks only to same-origin `/api/*`.
- Animation: use Motion (`import { m } from "motion/react"`; `LazyMotion strict` is global, so `m.*`, never `motion.*`), springs from `@via/ui` (`SPRING`...), transform/opacity/filter only, and respect `prefers-reduced-motion` (`useReducedMotion` for loops, tilt and parallax).
- Pin JS versions that are at least two weeks old; Python deps are locked in `apps/api/requirements.lock`.

## Tests
- Engineering fixtures need documented provenance and licence (`tests/engineering/fixtures/README.md`). Expected values are derived by hand, not copied from parser output.
- Studio's `real-boards.test.ts` and `edit-parity.test.ts` run when the real boards are fetched and `.venv` exists, and are skipped otherwise. CI sets `VIA_REQUIRE_REAL_BOARDS=1`, so there they can't be skipped.
- An edit means the same in three places: `via_pcb/*_edit.py` (file and model), `via_opt/changes.py`, `states.py` and `board_objects.py` (rules) and `apps/web/lib/studio/component-state.ts`, `board-objects.ts` and `live-board.ts` (screen). Change them together; `edit-parity.test.ts` compares the first and the last, for every kind of object. `scripts/kicad_compare.py --open` asks KiCad 5 to 9 whether they read what VIA wrote (Docker).
- VIA can only change boards of a format whose adapter is `writable` (KiCad). New routes that change a board go through `designs.require_writable`; the web app asks `cantWrite(revision)`. `scripts/kicad_import.py` compares VIA's reading of an EAGLE board with KiCad 10's, and `scripts/kicad_ipc2581.py` its reading of KiCad's IPC-2581 exports with that of the KiCad boards (Docker).
- `via_pcb/kicad_write.py` writes a whole board from the model, but only for boards converted from another tool (`via_pcb/convert.py`); a KiCad board is always patched in its own file. A field added to the model needs a line in the writer: `test_convert.py` writes real KiCad boards anew and compares. What a conversion loses is said in its notes. `scripts/kicad_convert.py` asks KiCad 9 and 10 about the result (Docker).
- What is connected and what is too close follows KiCad's rules, in `via_pcb/analysis/connectivity.py`, `apps/web/lib/studio/connectivity.ts` and `clearance.ts`. After a change, the tests against KiCad's own numbers must pass; `scripts/kicad_connectivity.py` and `kicad_clearance.py` ask KiCad again (Docker).
- The browser tests register 10 accounts, which is the API's hourly sign-up limit per address (on in CI). Add checks to an existing test or share its account; don't add an 11th or relax the limit. `studio.spec.ts` runs in Chromium, Firefox and WebKit with one account: Chromium registers it, the others sign in.
- Firefox stops painting when a `filter: blur()` is on a wrapper that contains glass, and `closePath` on a canvas path with thousands of shapes takes seconds in Chromium. Neither is used.
- A checkpoint is done only when lint, types and tests pass.
- New API routes are picked up by `tests/integration/test_security_regression.py`: public routes go in `PUBLIC`, query-scoped ones in `QUERY_SCOPED`, write bodies in `BODIES`, other required query parameters in `QUERY`; new id path parameters go in `ID_PARAMS` (and the `world` fixture).
- Analysis checks: follow docs/FINDINGS_SYSTEM.md "Adding a check". Honest `source`/`verification`, evidence measured not invented, hand-derived tests including a clean case, bump the check `version` on logic changes.
