"""Wipe the TEST database and fill it with a small, fictional Metro Detroit universe.

Usage (from backend/):
  python seed.py --test       # wipes + seeds DATABASE_URL_TEST

Any other invocation refuses, and so does a DATABASE_URL_TEST that names anything but a
test or verify database: the wipe empties every table it finds. Mock data has no place
in prod, and before 2026-12-21 a run without --test (a typo, or --help) wrote it there.

The data goes in through the API itself (in-process, the way the test suite calls
it), not as hand-built ORM rows: set and alliance names come out of their name
variants, join tables and the death sync run, and every write reaches the audit
log, exactly as when a user creates them in the UI. So the seed keeps up with the
schema instead of rotting with it, which is what the previous version did: it had
not imported since the citations rebuild of 2026-10-04.

Login afterwards: admin@squiidwiki.dev / admin1234. The admin carries the prod
admin's UUID, so the sidebar's prod/test toggle keeps working for that account.
"""

import asyncio
import sys
import uuid
from collections.abc import AsyncGenerator

from httpx import ASGITransport, AsyncClient
from sqlalchemy import make_url, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.auth.security import hash_password
from app.core.audit import attach_audit_listeners
from app.core.config import settings
from app.core.database import get_prod_session, get_session
from app.core.enums import GlobalRole, UniverseRole
from app.crud.stats import refresh_materialized_views
from app.main import app
from app.models import User, UserUniverseAccess

ADMIN_EMAIL = "admin@squiidwiki.dev"
ADMIN_PASSWORD = "admin1234"
# UUID of admin@squiidwiki.dev in prod: auth always reads prod, so the same id here
# lets a prod login see this universe when the backend is toggled to test.
PROD_ADMIN_ID = uuid.UUID("e44913fe-9a60-4ff6-9728-82abf2804c1a")
# The only databases this script may empty.
WIPEABLE = ("squiidwiki_test", "squiidwiki_verify_")


def ym(year: int, month: int) -> dict:
    return {"year": year, "month": month, "precision": "YM", "approx": False}


def ymd(year: int, month: int, day: int) -> dict:
    return {"year": year, "month": month, "day": day, "precision": "YMD", "approx": False}


async def wipe(session: AsyncSession) -> None:
    """Empty every table the schema has (not a list kept by hand), but not alembic_version."""
    tables = (
        (
            await session.execute(
                text(
                    "SELECT quote_ident(tablename) FROM pg_tables "
                    "WHERE schemaname = 'public' AND tablename <> 'alembic_version'"
                )
            )
        )
        .scalars()
        .all()
    )
    await session.execute(text(f"TRUNCATE TABLE {', '.join(tables)} CASCADE"))
    await session.commit()
    print(f"  Wiped {len(tables)} tables.")


class Api:
    """Thin wrapper that fails loudly: a seed that half-works is worse than none."""

    def __init__(self, client: AsyncClient, token: str) -> None:
        self.client = client
        self.headers = {"Authorization": f"Bearer {token}"}
        # Sent on every call once the universe exists: several routes require it as a
        # query parameter, and routes that do not declare it ignore it.
        self.params: dict[str, str] = {}

    async def post(self, path: str, body: dict) -> dict:
        resp = await self.client.post(
            f"/api/v1{path}", json=body, headers=self.headers, params=self.params
        )
        if resp.status_code != 201:
            raise SystemExit(f"POST {path} -> {resp.status_code}: {resp.text}")
        return resp.json()

    async def patch(self, path: str, body: dict) -> dict:
        resp = await self.client.patch(
            f"/api/v1{path}", json=body, headers=self.headers, params=self.params
        )
        if resp.status_code != 200:
            raise SystemExit(f"PATCH {path} -> {resp.status_code}: {resp.text}")
        return resp.json()


async def seed(api: Api, session: AsyncSession) -> None:
    universe = await api.post(
        "/universes/",
        {
            "name": "Metro Detroit",
            "slug": "metro-detroit",
            "description": "Fictional data for local development and verification.",
        },
    )
    u = universe["id"]
    api.params = {"universe_id": u}
    session.add(
        UserUniverseAccess(user_id=PROD_ADMIN_ID, universe_id=uuid.UUID(u), role=UniverseRole.ADMIN)
    )
    await session.commit()

    detroit = await api.post("/municipalities/", {"universe_id": u, "name": "Detroit"})
    ecorse = await api.post("/municipalities/", {"universe_id": u, "name": "Ecorse"})
    await api.post("/municipalities/", {"universe_id": u, "name": "River Rouge"})

    news = await api.post(
        "/sources/",
        {
            "universe_id": u,
            "url": "https://example.com/article",
            "title": "Street conflict report, Aug 2023",
            "reliability": "MEDIUM",
        },
    )
    court = await api.post(
        "/sources/",
        {
            "universe_id": u,
            "url": "https://example.com/court-docs",
            "title": "County court records 2022",
            "reliability": "HIGH",
        },
    )

    eastside = await api.post("/alliances/", {"universe_id": u, "name": "Eastside Coalition"})

    ghost_gang = await api.post(
        "/sets/",
        {
            "universe_id": u,
            "name": "Ghost Gang",
            "bio": "East side crew, founded early 2010s.",
            "alliance_ids": [eastside["id"]],
            "municipality_id": detroit["id"],
        },
    )
    seven_mile = await api.post(
        "/sets/",
        {
            "universe_id": u,
            "name": "Seven Mile Boys",
            "bio": "Northwest side.",
            "municipality_id": detroit["id"],
            "enemy_ids": [ghost_gang["id"]],
        },
    )
    river_crew = await api.post(
        "/sets/",
        {
            "universe_id": u,
            "name": "River Crew",
            "municipality_id": ecorse["id"],
            "enemy_ids": [seven_mile["id"]],
        },
    )

    def member(nickname: str, status: str, *sets: dict, **extra) -> dict:
        affiliations = [{"set_id": s["id"], "is_primary": i == 0} for i, s in enumerate(sets)]
        return {
            "universe_id": u,
            "nickname": nickname,
            "status": status,
            "affiliations": affiliations,
            **extra,
        }

    ghost = await api.post(
        "/members/", member("Ghost", "FREE", ghost_gang, dob={"year": 1995, "precision": "Y"})
    )
    dice = await api.post("/members/", member("Dice", "LOCKED", ghost_gang, seven_mile))
    lil_ray = await api.post("/members/", member("Lil Ray", "FREE", seven_mile))
    ko = await api.post("/members/", member("KO", "FREE", seven_mile))
    shadow = await api.post("/members/", member("Shadow", "UNKNOWN", river_crew))
    await api.patch(f"/sets/{ghost_gang['id']}", {"founder_id": ghost["id"]})

    # Two killings: the death sync marks Lil Ray and KO DEAD with a date and a link.
    murder1 = await api.post(
        "/incidents/",
        {
            "universe_id": u,
            "type": "MURDER",
            "date": ym(2023, 8),
            "municipality_id": detroit["id"],
            "location_text": "E Warren Ave",
            "narrative": "Altercation between Ghost Gang and Seven Mile Boys.",
            "verified": True,
            "participants": [
                {"member_id": ghost["id"], "role": "SHOOTER", "outcome": "UNHARMED"},
                {"member_id": lil_ray["id"], "role": "VICTIM", "outcome": "KILLED"},
            ],
        },
    )
    await api.post(
        "/incidents/",
        {
            "universe_id": u,
            "type": "SHOOTING",
            "date": ymd(2023, 11, 3),
            "municipality_id": ecorse["id"],
            "location_text": "Outer Drive near Ecorse Rd",
            "narrative": "Drive-by, one injured.",
            "participants": [
                {"member_id": ko["id"], "role": "SHOOTER", "outcome": "UNHARMED"},
                {"member_id": shadow["id"], "role": "VICTIM", "outcome": "INJURED"},
            ],
        },
    )
    await api.post(
        "/incidents/",
        {
            "universe_id": u,
            "type": "MURDER",
            "date": ym(2024, 2),
            "municipality_id": detroit["id"],
            "location_text": "7 Mile Rd",
            "narrative": "Retaliation for the November shooting.",
            "verified": True,
            "participants": [
                {"member_id": dice["id"], "role": "ASSISTED", "outcome": "UNHARMED"},
                {"member_id": ko["id"], "role": "VICTIM", "outcome": "KILLED"},
            ],
        },
    )

    for source, kind, entity in [
        (news, "member", ghost),
        (court, "member", lil_ray),
        (news, "member", ko),
        (court, "incident", murder1),
    ]:
        await api.post(
            "/citations/",
            {"source_id": source["id"], "entity_type": kind, "entity_id": entity["id"]},
        )

    await refresh_materialized_views(session)
    await session.commit()

    print(f"  [TEST] Seeded {universe['name']} ({universe['slug']})")
    print("  Municipalities: Detroit, Ecorse, River Rouge")
    print("  Sets: Ghost Gang (Eastside Coalition), Seven Mile Boys, River Crew")
    print("  Members: Ghost, Dice, Lil Ray (dead), KO (dead), Shadow")
    print("  Incidents: 2 murders, 1 shooting. Sources: 2, cited 4 times")
    print(f"  Login: {ADMIN_EMAIL} / {ADMIN_PASSWORD}")


async def main() -> None:
    db_name = make_url(settings.database_url_test).database or ""
    if not db_name.startswith(WIPEABLE):
        sys.exit(f"Refusing to wipe {db_name!r}: DATABASE_URL_TEST must name a test database.")
    print(f"Database: {db_name}")

    engine = create_async_engine(settings.database_url_test, poolclass=NullPool)
    sessions = async_sessionmaker(engine, expire_on_commit=False)

    async def test_session() -> AsyncGenerator[AsyncSession, None]:
        async with sessions() as s:
            yield s

    # Every request, auth included, goes to the test database.
    app.dependency_overrides[get_session] = test_session
    app.dependency_overrides[get_prod_session] = test_session
    attach_audit_listeners()  # the ASGI client skips the app's lifespan

    async with sessions() as session:
        print("Wiping test DB...")
        await wipe(session)
        session.add(
            User(
                id=PROD_ADMIN_ID,
                email=ADMIN_EMAIL,
                hashed_password=hash_password(ADMIN_PASSWORD),
                global_role=GlobalRole.ADMIN,
            )
        )
        await session.commit()

        print("Seeding...")
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://seed") as client:
            resp = await client.post(
                "/api/v1/auth/login", json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD}
            )
            resp.raise_for_status()
            await seed(Api(client, resp.json()["access_token"]), session)

    app.dependency_overrides.clear()
    await engine.dispose()


if __name__ == "__main__":
    if sys.argv[1:] != ["--test"]:
        sys.exit(
            "seed.py only seeds the test database: run `python seed.py --test`.\n"
            "It wipes DATABASE_URL_TEST first. It never writes to prod."
        )
    asyncio.run(main())
