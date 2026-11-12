"""POST /api/v1/depot: the private drop box that writes files to disk, not R2."""

import json
import uuid

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.crud import create_user
from app.core.config import settings
from app.core.enums import GlobalRole
from app.routers import depot as depot_module

pytestmark = pytest.mark.asyncio(loop_scope="session")

URL = "/api/v1/depot"

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
PDF = b"%PDF-1.7\n" + b"x" * 64
MP4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64
WEBM = b"\x1a\x45\xdf\xa3" + b"\x00" * 64


def _uid() -> str:
    return uuid.uuid4().hex[:8]


def _part(name: str, data: bytes, ctype: str = "application/octet-stream"):
    return ("files", (name, data, ctype))


@pytest.fixture
def depot(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "depot_dir", tmp_path)
    return tmp_path


@pytest_asyncio.fixture(loop_scope="session")
async def admin(client: AsyncClient, db_session: AsyncSession) -> dict:
    email = f"depot_{_uid()}@example.com"
    await create_user(db_session, email, "adminpass", GlobalRole.ADMIN)
    resp = await client.post("/api/v1/auth/login", json={"email": email, "password": "adminpass"})
    return {"email": email, "headers": {"Authorization": f"Bearer {resp.json()['access_token']}"}}


async def _universe(client: AsyncClient, admin: dict) -> tuple[str, str]:
    slug = f"uni-{_uid()}"
    resp = await client.post(
        "/api/v1/universes/",
        json={"name": f"Uni {_uid()}", "slug": slug},
        headers=admin["headers"],
    )
    assert resp.status_code == 201
    return resp.json()["id"], slug


async def _member(client: AsyncClient, admin: dict, universe_id: str) -> str:
    resp = await client.post(
        "/api/v1/members/",
        json={"universe_id": universe_id, "nickname": f"Nick{_uid()}", "status": "FREE"},
        headers=admin["headers"],
    )
    assert resp.status_code == 201
    return resp.json()["id"]


def _batches(depot):
    return sorted(p for p in depot.iterdir() if p.is_dir())


async def test_requires_login(anon_client: AsyncClient, depot):
    resp = await anon_client.post(URL, data={"universe_id": str(uuid.uuid4()), "note": "x"})
    assert resp.status_code == 401
    assert list(depot.iterdir()) == []


async def test_closed_when_folder_not_configured(client, admin, monkeypatch):
    monkeypatch.setattr(settings, "depot_dir", None)
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL, data={"universe_id": universe_id, "note": "x"}, headers=admin["headers"]
    )
    assert resp.status_code == 503
    assert resp.json()["code"] == "depot_closed"


async def test_batch_of_image_pdf_and_video_is_written(client, admin, depot):
    universe_id, slug = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id, "note": "from the court clerk"},
        files=[
            _part("Capture écran 1.JPG", JPEG, "image/jpeg"),
            _part("docket.pdf", PDF, "application/pdf"),
            _part("clip.mp4", MP4, "video/mp4"),
            _part("clip.webm", WEBM, "video/webm"),
        ],
        headers=admin["headers"],
    )
    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert body["files"] == 4
    assert body["bytes"] == len(JPEG) + len(PDF) + len(MP4) + len(WEBM)

    (batch,) = _batches(depot)
    assert batch.name == body["batch"]
    stored = sorted(p.name for p in batch.iterdir())
    assert stored == [
        "01-Capture-ecran-1.jpg",
        "02-docket.pdf",
        "03-clip.mp4",
        "04-clip.webm",
        "meta.json",
    ]
    assert (batch / "01-Capture-ecran-1.jpg").read_bytes() == JPEG
    assert (batch / "03-clip.mp4").read_bytes() == MP4

    meta = json.loads((batch / "meta.json").read_text())
    assert meta["sender"] == admin["email"]
    assert meta["universe"] == slug
    assert meta["note"] == "from the court clerk"
    assert meta["about"] is None
    assert meta["files"][0]["original_name"] == "Capture écran 1.JPG"
    assert meta["files"][0]["bytes"] == len(JPEG)

    journal = (depot / "JOURNAL.md").read_text()
    assert batch.name in journal
    assert admin["email"] in journal
    assert "> from the court clerk" in journal
    assert journal.count("- [ ] filed") == 1


async def test_second_batch_appends_to_the_journal(client, admin, depot):
    universe_id, _ = await _universe(client, admin)
    for note in ("first", "second"):
        resp = await client.post(
            URL, data={"universe_id": universe_id, "note": note}, headers=admin["headers"]
        )
        assert resp.status_code == 201
    journal = (depot / "JOURNAL.md").read_text()
    assert journal.count("# Depot journal") == 1
    assert journal.count("- [ ] filed") == 2


async def test_note_alone_is_accepted(client, admin, depot):
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL, data={"universe_id": universe_id, "note": "date is wrong"}, headers=admin["headers"]
    )
    assert resp.status_code == 201
    assert resp.json()["files"] == 0
    (batch,) = _batches(depot)
    assert json.loads((batch / "meta.json").read_text())["files"] == []
    assert "note only" in (depot / "JOURNAL.md").read_text()


async def test_nothing_to_send_is_refused(client, admin, depot):
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL, data={"universe_id": universe_id, "note": "  "}, headers=admin["headers"]
    )
    assert resp.status_code == 400
    assert resp.json()["code"] == "depot_empty"
    assert list(depot.iterdir()) == []


async def test_pdf_extension_with_jpeg_bytes_is_refused(client, admin, depot):
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id},
        files=[_part("fake.pdf", JPEG)],
        headers=admin["headers"],
    )
    assert resp.status_code == 415
    assert resp.json()["code"] == "unsupported_type"
    assert list(depot.iterdir()) == []


async def test_video_extension_with_pdf_bytes_is_refused(client, admin, depot):
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id},
        files=[_part("fake.mp4", PDF)],
        headers=admin["headers"],
    )
    assert resp.status_code == 415
    assert list(depot.iterdir()) == []


@pytest.mark.parametrize("name", ["run.exe", "page.html", "archive.zip", "noext"])
async def test_extension_outside_the_whitelist_is_refused(client, admin, depot, name):
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id},
        files=[_part(name, JPEG)],
        headers=admin["headers"],
    )
    assert resp.status_code == 415
    assert list(depot.iterdir()) == []


async def test_empty_file_is_refused(client, admin, depot):
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id},
        files=[_part("empty.pdf", b"")],
        headers=admin["headers"],
    )
    assert resp.status_code == 400
    assert resp.json()["code"] == "empty_file"
    assert list(depot.iterdir()) == []


async def test_file_over_the_limit_is_refused(client, admin, depot, monkeypatch):
    monkeypatch.setattr(depot_module, "MAX_FILE_BYTES", len(PDF) - 1)
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id},
        files=[_part("big.pdf", PDF)],
        headers=admin["headers"],
    )
    assert resp.status_code == 413
    assert resp.json()["code"] == "file_too_large"
    assert list(depot.iterdir()) == []


async def test_batch_over_the_limit_is_refused_and_leaves_nothing(
    client, admin, depot, monkeypatch
):
    # Each file fits alone; the second one tips the batch over.
    monkeypatch.setattr(depot_module, "MAX_BATCH_BYTES", len(PDF) + len(JPEG) - 1)
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id},
        files=[_part("a.pdf", PDF), _part("b.jpg", JPEG)],
        headers=admin["headers"],
    )
    assert resp.status_code == 413
    assert resp.json()["code"] == "batch_too_large"
    assert list(depot.iterdir()) == []


async def test_too_many_files_are_refused(client, admin, depot, monkeypatch):
    monkeypatch.setattr(depot_module, "MAX_FILES", 2)
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id},
        files=[_part(f"{i}.pdf", PDF) for i in range(3)],
        headers=admin["headers"],
    )
    assert resp.status_code == 400
    assert resp.json()["code"] == "depot_too_many"
    assert list(depot.iterdir()) == []


async def test_failure_midway_removes_the_whole_batch(client, admin, depot):
    """A valid first file must not survive when the second one is refused."""
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id, "note": "keep me out"},
        files=[_part("good.pdf", PDF), _part("bad.pdf", JPEG)],
        headers=admin["headers"],
    )
    assert resp.status_code == 415
    assert list(depot.iterdir()) == []


async def test_path_traversal_in_a_filename_is_neutralised(client, admin, depot):
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id},
        files=[_part("../../../evil.pdf", PDF)],
        headers=admin["headers"],
    )
    assert resp.status_code == 201
    (batch,) = _batches(depot)
    assert sorted(p.name for p in batch.iterdir()) == ["01-evil.pdf", "meta.json"]
    # Nothing was written next to, or above, the drop folder.
    assert sorted(p.name for p in depot.iterdir()) == sorted(["JOURNAL.md", batch.name])
    assert not (depot.parent / "evil.pdf").exists()


async def test_unknown_universe_is_refused(client, admin, depot):
    resp = await client.post(
        URL, data={"universe_id": str(uuid.uuid4()), "note": "x"}, headers=admin["headers"]
    )
    assert resp.status_code == 404
    assert resp.json()["code"] == "universe_not_found"
    assert list(depot.iterdir()) == []


async def test_batch_about_a_member_records_the_row_label(client, admin, depot):
    universe_id, _ = await _universe(client, admin)
    member_id = await _member(client, admin, universe_id)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id, "member_id": member_id},
        files=[_part("shot.jpg", JPEG)],
        headers=admin["headers"],
    )
    assert resp.status_code == 201, resp.text
    (batch,) = _batches(depot)
    about = json.loads((batch / "meta.json").read_text())["about"]
    assert about["kind"] == "member"
    assert about["id"] == member_id
    assert about["label"].startswith("Nick")


async def test_member_of_another_universe_is_refused(client, admin, depot):
    universe_id, _ = await _universe(client, admin)
    other_id, _ = await _universe(client, admin)
    member_id = await _member(client, admin, other_id)
    resp = await client.post(
        URL,
        data={"universe_id": universe_id, "member_id": member_id, "note": "x"},
        headers=admin["headers"],
    )
    assert resp.status_code == 404
    assert resp.json()["code"] == "depot_target_not_found"
    assert list(depot.iterdir()) == []


async def test_two_targets_are_refused(client, admin, depot):
    universe_id, _ = await _universe(client, admin)
    resp = await client.post(
        URL,
        data={
            "universe_id": universe_id,
            "member_id": str(uuid.uuid4()),
            "set_id": str(uuid.uuid4()),
            "note": "x",
        },
        headers=admin["headers"],
    )
    assert resp.status_code == 400
    assert resp.json()["code"] == "depot_one_target"
