# Phase 2: initial safety report (Step 0 and R7)

**Date:** 2026-12-21. **Machine:** local Windows development computer.

**Outcome:** Steps 1 and 2 were completed and verified. **Step 3 stopped by rule:** neither backend copy has a development database URL, so the `.env` files were not changed. **Step 4 was therefore not run:** `dist/` was not rebuilt. One manual action from you unblocks both (section 6).

## 1. Actions completed

| # | Action | Result | Verified how |
|---|---|---|---|
| 1 | Secured the uncommitted backend work | Branch `chore/phase-2-production-safety`, local commit **`205059e`**, 53 files. Not pushed | `git status` clean after the commit; `git log` |
| 2 | Checked that nothing sensitive is in the commit | No `.env`, keys, credentials, private keys or dumps | See section 2 |
| 3 | Stopped PID 28340, the outdated API | Stopped; port 4311 free | See section 3 |
| 4 | Checked both backend `.env` files | Both still point at production Neon. **Not changed:** no development URL exists | See section 4 |
| 5 | Rebuild of `dist/` | **Not done:** Step 4 requires a development database first | `dist/` confirmed stale (section 5) |

## 2. Git commit details

- **Repository:** `c:\Users\user\Desktop\Ryt\rytsense-hvac-audit-api-1`.
- **Branch:** `chore/phase-2-production-safety`, created from `feat/instant-website-report` at `7574ce1`.
- **Commit:** `205059e` "wip: HVAC Growth Audit report with R1-R4 fixes (local safety snapshot)". It contains 53 files (+5,803/−101):
  - 26 modified files;
  - 27 new files: migration 0004, `src/services/growth/`, the profile, growth jobs and repositories, the logo, new tests, `docs/GROWTH-REPORT.md` and the four review documents.
- **Push:** none. `origin/feat/instant-website-report` is still at `7574ce1`.
- **Preserved:**
  - the working tree was clean after the commit, with 0 unstaged and 0 untracked files;
  - no file was deleted;
  - `feat/instant-website-report` still points at `7574ce1`, so the work is now reachable from the new branch.
- **Secret checks before committing:**
  - `.env` is ignored by `.gitignore`. It is not in the commit (`git ls-tree` shows no `.env`).
  - A pattern scan of every staged change found 0 matches for Google API keys, database URLs with passwords, `sk-`, `npg_` and `ghp_` tokens, private-key blocks, and Neon host names.
  - The only environment file in the commit is `.env.example`. Its changes are four empty placeholders (`RYTSENSE_*=`) and comments.
- **Something you should know:** when I started, all 53 changes were already staged. The index was changed at 15:20:19, a minute before my first command, and I had not run `git add`. Something else staged them, probably the VS Code Git panel or another session. I checked that the staged content matched the working tree exactly before committing, and committed nothing else.
- **For awareness:** a remote branch `origin/claude/audit-spend-and-stuck-jobs-dec20` (head `71ad1be`, 2026-12-20) holds other work on the same project, for example "Render blueprint: migrate before start". It may overlap with this branch when the two are merged.

## 3. Process verification (PID 28340)

**Checked immediately before stopping**, the same values as in the inspection:

| Item | Value |
|---|---|
| Executable | `C:\Program Files\nodejs\node.exe` |
| Command | `node dist/src/server.js` |
| Started | 2026-12-18 17:53:58 |
| Parent | PID 23728 (`cmd`), started by `npm run start` (PID 27688) |
| Owner of port 4311 | PID 28340 only |
| Database connection | 1 connection to remote port 5432, at the address of the production Neon host in `.env` |

**Action:** `Stop-Process -Id 28340`, and no other process.

**After:**
- PID 28340 is gone.
- Port 4311 has no listener and no other sockets.
- Its parents (23728, 27688) exited on their own; I did not stop them.
- No process on this machine holds a connection to the production Neon address.
- Ports 3000 and 3001 were not touched (neither was listening).

## 4. Database environment verification

Host names are classified, not shown.

| Variable | This folder (`rytsense-hvac-audit-api-1`) | `rytsense-hvac-audit-api` |
|---|---|---|
| `NODE_ENV` | development | development |
| `DATABASE_URL` | **Neon**, database `hvac_audit`: **UNSAFE** | **Neon**, database `hvac_audit`: **UNSAFE** |
| `MIGRATION_DATABASE_URL` | **Neon**, database `hvac_audit`: **UNSAFE** | **Neon**, database `hvac_audit`: **UNSAFE** |
| `TEST_DATABASE_URL` | Local, `hvac_audit_test`, port 54329 | empty |
| Other database settings | `DATABASE_SSL=auto`, `DB_POOL_MAX` set | same |

**Why I did not use `TEST_DATABASE_URL` as the development database:** the integration tests drop the whole schema (`DROP SCHEMA public CASCADE`, [tests/helpers/db.ts:40](tests/helpers/db.ts#L40)) and truncate every table on each run. A development database there would be wiped by every test run, and a running API would interfere with the tests. The rules say not to guess a URL, so I stopped here.

**Present state:** with PID 28340 stopped, nothing on this machine is connected to production. Both `.env` files still name production, so **running `npm start` or `npm run dev` in either folder would connect to production again**. Do not start either until section 6 is done.

## 5. Build and type-check results

| Check | Result |
|---|---|
| `dist/` contents | **Stale.** `dist/src/server.js` was built 2026-12-20 12:52:40. It contains none of the R1–R4 code (`RIVAL_CATEGORY_QUERY`, `MIN_OVERALL_CHECKS`, `HOMEPAGE_RETRY_TIMEOUT_MS`, `classifyArea`, `isMobileViewport`: 0 matches in `dist/`, present in `src/`) |
| Rebuild | Not run (blocked; section 6) |
| Type check | Not run in this step. In the inspection earlier today, `tsc --noEmit` passed on the same source, now committed as `205059e` |

## 6. Remaining manual actions

1. **Provide a development database URL** for the local backend. It must not be the production Neon database. Either:
   - a **Neon development branch** created from production (copy-on-write; changes do not affect production). It needs migrations up to 0004 applied to the branch, by you or with your approval; or
   - a **separate local database** on the existing local PostgreSQL server (port 54329), for example `hvac_audit_dev`. It also needs migrations applied, which this task did not allow.

   Tell me which, and give the URL in a way that does not echo it, for example by editing `.env` yourself. I will then:
   - point `DATABASE_URL` at it, in both folders or only this one;
   - remove `MIGRATION_DATABASE_URL`, or point it at the same development database;
   - verify the host is not production;
   - delete and rebuild `dist/`, run the type check, and confirm the R1–R4 code is in the build.
2. **Second folder** (`rytsense-hvac-audit-api`, one commit, migration 0001 only): decide whether to keep it. If kept, point it at a development database too. If not needed, archive or delete it yourself.
3. **Do not start the API** in either folder until step 1 is done.
4. The production migration state is still unconfirmed. `npm run db:migrate:status` needs the production connection and was not run.

## 7. Files changed

| File | Change |
|---|---|
| Git | New branch `chore/phase-2-production-safety`; commit `205059e` (all existing work; no content changes) |
| `PHASE-2-INITIAL-SAFETY-REPORT.md` | New (this report). Not committed |
| `.env` (both folders) | Not changed |
| `dist/` | Not changed |
| Application source, tests, migrations | Not changed |

Nothing was pushed, deployed or migrated, and no database was connected to.
