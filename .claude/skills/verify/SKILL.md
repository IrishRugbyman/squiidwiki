---
name: verify
description: Prove a squiidwiki change works by running the app the way a user would - its own backend and frontend on free ports, a throwaway database with seed data, a headless browser (Playwright MCP) that logs in, walks through the changed screens, tries one thing that must fail and saves a screenshot - then stops everything it started. Use before calling any backend or frontend change done, and when the user says "verify", "check it in the browser", "does it actually work", "show me", "screenshot it", "test it for real" or "reproduce the bug". Never touches squiidwiki_prod, the live service on :8001, R2 or the live frontend/dist.
---

# Verify a change in the running app

Tests and `tsc` prove the code compiles and the units agree with themselves. This
proves a person can use the change. A UI bug is reproduced here **before** the fix
and the same steps are replayed after it.

## What must never happen

The live wiki runs from `/home/lbzgiu/squiidape/squiidwiki` on branch `refactor`:
`squiidwiki.service` on **:8001** against **`squiidwiki_prod`**, and nginx serves
**`frontend/dist`** straight from that checkout. Every default in the code points there.

- **Never** write to `squiidwiki_prod`, and never to `squiidwiki_test` either: that one
  belongs to pytest (its fixtures `create_all` into it). This skill makes its own
  database, `squiidwiki_verify_<id>`, and drops it at the end.
- The app reads `DATABASE_URL_PROD` for everything, auth included (`_active_db` starts
  at `"prod"` in `backend/app/core/database.py`), and `seed.py --test` empties every
  table of `DATABASE_URL_TEST`. So both URLs are overridden to the verify database, and
  step 3 checks the override **before any write**.
- R2 credentials are blanked (uploads would land in the one real bucket), `DEPOT_DIR`
  points into the run folder (the real one is the private research tree), and
  `SECRET_KEY` is a fresh random value (the seed's admin carries the prod admin's
  UUID, so a token signed with the prod key would be valid on the live API).
- Do not run `deploy.sh`, do not touch `squiidwiki.service`, do not `npm run build`
  into `frontend/dist` of the live checkout, do not use port 8001.
- Never print `.env` or any value from it. This skill does not need it at all.
- Screenshots of a populated page never go into the repo (it is public). The run
  folder is outside it.

## 0. Where to run

In your own worktree, never in the live checkout (its `frontend/dist` is the site, and
its branch is the one deployed). If you have none:

```bash
cd /home/lbzgiu/squiidape/squiidwiki && git worktree add -b <branch> /home/lbzgiu/squiidape/worktrees/<name> refactor
```

Every command below starts with `source "$RUN/env.sh"` (written in step 1), because
shell variables do not survive between tool calls. Keep the `RUN` path step 1 prints.
A fresh worktree has no `.env`, and that is how it should stay: nothing here needs it.
Never pipe a step into `tail` or `grep` without checking the step's own exit code: a
failed migration piped into `tail` still exits 0.

## 1. Run folder, ports and environment

Run from the root of your worktree:

```bash
W=$(git rev-parse --show-toplevel) && case "$W" in /home/lbzgiu/squiidape/squiidwiki) echo "STOP: this is the live checkout, use a worktree"; exit 1;; esac
RUN=$(mktemp -d "$HOME/.cache/sqw-verify.XXXXXX") && ID=$(basename "$RUN" | cut -d. -f2 | tr 'A-Z' 'a-z')
port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
API_PORT=$(port); WEB_PORT=$(port); while [ "$WEB_PORT" = "$API_PORT" ]; do WEB_PORT=$(port); done
mkdir -p "$RUN/depot" "$RUN/shots"
cat > "$RUN/env.sh" <<EOF
export W='$W' RUN='$RUN' ID='$ID'
export DB='squiidwiki_verify_$ID'
export VERIFY_DB_URL='postgresql+asyncpg://lbzgiu@/squiidwiki_verify_$ID?host=/var/run/postgresql'
export API_PORT=$API_PORT WEB_PORT=$WEB_PORT
export API_PROXY_TARGET='http://127.0.0.1:$API_PORT'
# What the backend reads. Real environment variables beat ../.env in pydantic-settings,
# so these win even in a checkout that has an .env.
export DATABASE_URL_PROD="\$VERIFY_DB_URL" DATABASE_URL_TEST="\$VERIFY_DB_URL"
export R2_ENDPOINT_URL= R2_ACCESS_KEY_ID= R2_SECRET_ACCESS_KEY= R2_BUCKET_PROD= R2_BUCKET_TEST=
export MDOC_PROXY= CENSUS_API_KEY= DEPOT_DIR='$RUN/depot'
export SECRET_KEY='$(python3 -c 'import secrets; print(secrets.token_hex(32))')'
export ENVIRONMENT=verify CORS_ORIGINS='["http://127.0.0.1:$WEB_PORT"]'
EOF
echo "RUN=$RUN  api :$API_PORT  web :$WEB_PORT"
```

The run folder is under `~/.cache`, not `/tmp`, because the Playwright MCP refuses to
write a screenshot outside `/home/lbzgiu`. It is outside the repo, which is public.
The URL names `+asyncpg` because Alembic's `env.py` takes it as given (plain
`postgresql://` makes it load psycopg2, which is not installed); the app adds the driver
itself, Alembic does not. It connects over the local socket as `lbzgiu`, so no password
is involved. `ENVIRONMENT=verify` keeps SQL echo off (it is on only for `development`)
and makes the refresh cookie `Secure`, which Chromium accepts on `127.0.0.1`.

## 2. Install

```bash
source "$RUN/env.sh" && cd "$W/backend" && uv venv -q --python 3.12 .venv && uv pip install -q --python .venv/bin/python -r requirements-dev.txt
```

```bash
source "$RUN/env.sh" && cd "$W/frontend" && npm ci --no-audit --no-fund
```

Run the two at once. Measured from a fresh worktree on 2026-12-21: 4 s for the venv
(uv's cache is warm), 16 s for `npm ci`. Skip either when it is already there and the
lockfile has not changed (`git diff --quiet refactor -- backend/requirements*.txt frontend/package-lock.json`).

## 3. Database, safety check, seed

`heavy` runs one job at a time for the whole box, so each `heavy` line below can wait
minutes behind other sessions' test suites before it starts (2.5 to 4 minutes per call
on 2026-12-21); the work itself takes 3 s (migrations from empty) and 5 s (seed). Run it
in the background and wait for it rather than timing it out.

Create and migrate the verify database:

```bash
source "$RUN/env.sh" && createdb "$DB" && cd "$W/backend" && heavy .venv/bin/python -m alembic upgrade head
```

**Safety check, before anything writes data.** Both of the app's engines must name the
verify database. Anything else: stop, drop nothing, find out why.

```bash
source "$RUN/env.sh" && cd "$W/backend" && .venv/bin/python -c "
import asyncio, os
from sqlalchemy import text
from app.core import database as d
async def main():
    for mode, eng in d._engines.items():
        async with eng.connect() as c:
            name = (await c.execute(text('select current_database()'))).scalar()
        print(mode, '->', name)
        assert name == os.environ['DB'], f'{mode} engine points at {name}, not {os.environ[\"DB\"]}'
    print('OK: both engines use', os.environ['DB'])
asyncio.run(main())"
```

Seed it. `--test` wipes and seeds `DATABASE_URL_TEST`, which is the verify database
here; the check above is what makes this safe.

```bash
source "$RUN/env.sh" && cd "$W/backend" && heavy .venv/bin/python seed.py --test
```

It refuses any other arguments, and any database not named `squiidwiki_test*` or
`squiidwiki_verify_*`. It empties every table, then builds the data through
the API in-process, so names, join tables, the death sync and the audit log behave as
they do in the UI. The result: universe `metro-detroit` (Detroit, Ecorse, River Rouge),
alliance Eastside Coalition, sets Ghost Gang, Seven Mile Boys, River Crew plus the
reserved Police / Civilian / Unknown, members Ghost, Dice, Lil Ray and KO (both DEAD
through the death sync) and Shadow, two murders and a shooting, two sources cited four
times, and the login **`admin@squiidwiki.dev` / `admin1234`**.
If the change needs data the seed lacks, create it through the UI or the API in step 5,
never by copying rows from prod.

## 4. Start the backend and the frontend

Both run under `batch-run` (`~/ops/README.md`, "Memory pressure protection"): their
own memory cap in `batch.slice`, outside the sessions' budget, without holding the
one `heavy` slot that every other session's pytest queues on. `batch-run` passes only
`PATH` into the unit, so the environment goes in through `env`.

```bash
source "$RUN/env.sh" && cd "$W/backend" && batch-run --name "sqw-verify-api-$ID" --mem 1G --no-alert --log "$RUN/api.log" -- env DATABASE_URL_PROD="$DATABASE_URL_PROD" DATABASE_URL_TEST="$DATABASE_URL_TEST" R2_ENDPOINT_URL= R2_ACCESS_KEY_ID= R2_SECRET_ACCESS_KEY= R2_BUCKET_PROD= R2_BUCKET_TEST= MDOC_PROXY= CENSUS_API_KEY= DEPOT_DIR="$DEPOT_DIR" SECRET_KEY="$SECRET_KEY" ENVIRONMENT="$ENVIRONMENT" CORS_ORIGINS="$CORS_ORIGINS" .venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port "$API_PORT"
```

```bash
source "$RUN/env.sh" && cd "$W/frontend" && batch-run --name "sqw-verify-web-$ID" --mem 1G --no-alert --log "$RUN/web.log" -- env API_PROXY_TARGET="$API_PROXY_TARGET" ./node_modules/.bin/vite --host 127.0.0.1 --port "$WEB_PORT" --strictPort
```

Wait for both, then prove the frontend's `/api` reaches **this** backend and not the
live one: a request with a random marker must show up in this backend's log.

```bash
source "$RUN/env.sh" && for i in $(seq 60); do curl -sf -o /dev/null "http://127.0.0.1:$API_PORT/health" && curl -sf -o /dev/null "http://127.0.0.1:$WEB_PORT/" && break; sleep 1; done
M=probe-$RANDOM$RANDOM && curl -s -o /dev/null "http://127.0.0.1:$WEB_PORT/api/v1/$M" && sleep 1 && grep -q "$M" "$RUN/api.log" && echo "OK: :$WEB_PORT/api goes to :$API_PORT" || echo "STOP: the proxy does not reach the verify backend"
```

If the probe fails, stop here: the Vite proxy is going somewhere else (check that
`frontend/vite.config.ts` reads `API_PROXY_TARGET`). Never browse a frontend whose API
you have not traced.

**The production build, when the change touches bundling, lazy routes or
`vite.config.ts`.** The user is served the build, not the dev server. Build into the run
folder, never `frontend/dist`, and serve it with `vite preview` on the same port
(stop the dev server first: `sudo systemctl stop "batch-sqw-verify-web-$ID"`):

```bash
source "$RUN/env.sh" && cd "$W/frontend" && npx tsc -b && npx vite build --outDir "$RUN/dist" --emptyOutDir
```

About 30 s, most of it `tsc -b`.

```bash
source "$RUN/env.sh" && cd "$W/frontend" && batch-run --name "sqw-verify-preview-$ID" --mem 1G --no-alert --log "$RUN/preview.log" -- env API_PROXY_TARGET="$API_PROXY_TARGET" ./node_modules/.bin/vite preview --outDir "$RUN/dist" --host 127.0.0.1 --port "$WEB_PORT" --strictPort
```

Then rerun the probe above.

## 5. Use it in the browser

The Playwright MCP tools (`mcp__plugin_playwright_playwright__*`) drive a headless
Chromium: the box has no display, and the MCP starts headless without one. Use the
snapshot's `ref`s to act; take a screenshot only as evidence. Three things that bit on
2026-12-21:

- **Viewport.** The MCP opens at about 780 px wide, where the app shows its mobile
  layout. Call `browser_resize` 1440 x 900 after the first navigation for the desktop
  layout; check the narrow one too when the change touches layout.
- **Wait for the thing you are about to use.** Routes load their chunk lazily and
  panels fill in separately: right after a reload the dashboard showed *Latest
  incidents* while the *Sets N* link was not there yet, so a click on it failed. Wait
  for that element (`browser_find` it, or `browser_wait_for` its text), not for a
  heading near it.
- **`browser_wait_for` takes the first match in the DOM, hidden or not.** List pages
  render each row twice (a mobile and a desktop version), so waiting for a row's
  text timed out on the hidden copy at every width. Use `browser_find`, which
  searches the accessibility snapshot (visible elements only), to check a row is there.

The sidebar footer reads *PROD DB*: that is only the name of the in-process mode. Both
modes point at the verify database in this run (step 3 checked it).

1. **Log in.** `browser_navigate` to `http://127.0.0.1:<WEB_PORT>/login`.
   `browser_snapshot`, then `browser_fill_form` the *Email* and *Password* textboxes with
   `admin@squiidwiki.dev` / `admin1234`, `browser_click` the *Sign in* button, then
   `browser_resize` 1440 x 900.
   Expect the URL to become `/metro-detroit` and the dashboard to show 5 members,
   6 sets, 3 incidents and 2 sources.
2. **Go through the part that changed**, as a user would get there: from the sidebar,
   a link or the command palette (`/`), not by typing the deep URL, unless the change
   is about deep links. Click, type, save, reload, and check what the page shows after
   the reload. Do it once the normal way, then once with an awkward case: a second
   item, an empty field, a long name, the same name twice, a back-button.
3. **Try one thing that should fail**, chosen for the change: a required field left
   empty, a duplicate, a value the backend must refuse (a set whose `name` disagrees
   with its primary variant is a 422), a PATCH to something deleted. Expect the
   refusal to be visible to the user (an inline error or a toast with the backend's
   message) and nothing to be saved: check `browser_network_requests` (no write was
   sent, or it came back 4xx) and the database (`psql -d "$DB"`). Two that need no
   change of yours: a wrong password must show *Email or password is incorrect.* and
   stay on `/login`; *New set* with the name left empty must show *At least one name
   variant is required* and send no POST.
4. **Check the plumbing.** `browser_console_messages` at level `error`, with `all`,
   must hold nothing but the 401s you caused (a failed login, and the 401 from
   `/auth/refresh` that the login page always gets before anyone has signed in), and
   `browser_network_requests` must show no 5xx. `grep -cE '" 5[0-9]{2} ' "$RUN/api.log"`
   must print 0.
5. **Screenshot.** `browser_take_screenshot` with an **absolute** `filename` in the run
   folder, e.g. `<RUN>/shots/after.png` (the MCP refuses paths outside `/home/lbzgiu`,
   and a relative name lands in its own `~/.playwright-mcp`). One of the changed
   screen, one of the failing case. Look at each with `Read` before showing it.
   Show them to the user with `SendUserFile` (they live outside the repo, which is
   public: never commit them).

To reproduce a bug before fixing it, do 1 and 2 on the unfixed code and screenshot
the failure; after the fix, restart the backend (`sudo systemctl restart
"batch-sqw-verify-api-$ID"`; Vite reloads the frontend itself) and replay the same steps.

## 6. Stop everything this run started

```bash
source "$RUN/env.sh" && for u in api web preview; do sudo systemctl stop "batch-sqw-verify-$u-$ID" 2>/dev/null; done; dropdb --if-exists "$DB" && echo "stopped, $DB dropped"
```

Then `browser_close`. Keep `$RUN` until the user has seen the screenshots, then
`rm -r "$RUN"`. Check nothing is left: `systemctl list-units 'batch-sqw-verify-*' --no-legend`
prints nothing, and `psql -d postgres -Atc "select datname from pg_database where datname like 'squiidwiki_verify%'"`
lists no database of yours.

## Report

Say what was **tested live** here (which screens, which inputs, what the failing case
showed), what was tested only by unit tests, and what was not checked. Attach the
screenshots. Name anything slow or flaky with its timing.
