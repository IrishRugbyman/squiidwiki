"""Private drop box: POST /api/v1/depot.

A batch of photos, PDFs and videos lands as plain files in
`settings.depot_dir/<batch>/` next to a `meta.json`, and a running `JOURNAL.md`
gets one entry with a checkbox. Nothing here touches R2 or the database beyond
checking that the universe and the entity a batch is about exist: the files are
research material to be read and filed by hand (renamed, transcribed, moved under
`research/<universe>/crews/` or `cases/`), not media to be shown on a page.

The gate is the wiki's own login (`CurrentUser`), so the drop is exactly as private
as the site. `DEPOT_DIR` has no default: an unset folder means 503, never open.
"""

import json
import re
import secrets
import unicodedata
import uuid
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Optional

from fastapi import APIRouter, Depends, File, Form, UploadFile
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.core.database import get_session
from app.core.errors import ApiError
from app.models.gang_set import GangSet
from app.models.incident import Incident
from app.models.member import Member
from app.models.universe import Universe

router = APIRouter(prefix="/depot", tags=["depot"])

MAX_FILES = 20
# One request is one batch, and wiki.lbzgiu.xyz sits behind Cloudflare, which refuses
# a request body over 100 MB (Free and Pro) before nginx ever sees it: measured on
# 2026-11-12, 90 MB reached this app and 120 MB got Cloudflare's own 413 page. 90 MiB
# stays under 100 MB whichever unit Cloudflare counts in, with room for the multipart
# framing. The page splits a bigger selection across several requests; a single file
# over this cannot come through the site at all.
MAX_FILE_BYTES = 90 * 1024 * 1024
MAX_BATCH_BYTES = 90 * 1024 * 1024
CHUNK = 1024 * 1024
MAX_NOTE = 4000

JOURNAL_NAME = "JOURNAL.md"


def _is_image(head: bytes) -> bool:
    if head.startswith(
        (
            b"\xff\xd8\xff",  # JPEG
            b"\x89PNG\r\n\x1a\n",
            b"GIF87a",
            b"GIF89a",
            b"II*\x00",  # TIFF little-endian
            b"MM\x00*",  # TIFF big-endian
        )
    ):
        return True
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return True
    return head[4:8] == b"ftyp"  # HEIC / HEIF


def _is_pdf(head: bytes) -> bool:
    return head.startswith(b"%PDF-")


def _is_video(head: bytes) -> bool:
    if head.startswith(b"\x1a\x45\xdf\xa3"):  # Matroska / WebM
        return True
    # ISO base media (mp4, m4v) opens on `ftyp`; older QuickTime .mov may open on
    # another top-level atom.
    return head[4:8] in {b"ftyp", b"moov", b"mdat", b"wide", b"free", b"skip"}


# The extension decides how a file is opened later, so the whitelist is on the
# extension and the magic-byte check must agree with the kind it implies: a
# `.pdf` holding JPEG bytes is refused, not stored under a false name.
KIND_BY_EXT: dict[str, Callable[[bytes], bool]] = {
    **dict.fromkeys(
        (".jpg", ".jpeg", ".png", ".webp", ".gif", ".heic", ".heif", ".tif", ".tiff"), _is_image
    ),
    ".pdf": _is_pdf,
    **dict.fromkeys((".mp4", ".mov", ".m4v", ".webm"), _is_video),
}


def _safe_stem(name: str) -> str:
    """ASCII, path-free, bounded stem for an uploaded filename."""
    stem = Path(Path(name or "").name).stem
    stem = unicodedata.normalize("NFKD", stem).encode("ascii", "ignore").decode()
    stem = re.sub(r"[^A-Za-z0-9._-]+", "-", stem).strip("-._")
    return stem[:60] or "file"


def _append_journal(depot: Path, meta: dict) -> None:
    """Add one entry to `depot/JOURNAL.md`, the running log of what came in.

    Failing to log must not fail a batch that already landed on disk: the files
    and their `meta.json` are the record, this is the convenience copy.
    """
    lines = [
        f"\n## {meta['received_at'][:16].replace('T', ' ')} UTC - `{meta['batch']}`\n",
        f"**From:** {meta['sender']} ({meta['universe']})\n",
    ]
    if meta["about"]:
        about = meta["about"]
        lines.append(f"**About:** {about['kind']} {about['label']} (`{about['id']}`)\n")
    if meta["files"]:
        lines.append("**Files:**\n")
        lines += [
            f'- `{f["stored_as"]}` ({f["bytes"] // 1024} KB, sent as "{f["original_name"]}")\n'
            for f in meta["files"]
        ]
    else:
        lines.append("**Files:** none, note only\n")
    if meta["note"]:
        lines.append("\n" + "\n".join(f"> {line}" for line in meta["note"].splitlines()) + "\n")
    lines.append("\n- [ ] filed: renamed, transcribed and moved to its crew or case\n")

    try:
        journal = depot / JOURNAL_NAME
        header = "" if journal.exists() else "# Depot journal\n"
        with journal.open("a", encoding="utf-8") as fh:
            fh.write(header + "".join(lines))
    except OSError:
        pass


async def _about(
    session: AsyncSession,
    universe_id: uuid.UUID,
    member_id: uuid.UUID | None,
    set_id: uuid.UUID | None,
    incident_id: uuid.UUID | None,
) -> dict | None:
    """What a batch is about, resolved so the label is the row's own, not the client's."""
    given = [
        (k, v) for k, v in (("member", member_id), ("set", set_id), ("incident", incident_id)) if v
    ]
    if len(given) > 1:
        raise ApiError(
            400, "depot_one_target", "A batch is about at most one of member, set or incident"
        )
    if not given:
        return None
    kind, ident = given[0]
    row = await session.get({"member": Member, "set": GangSet, "incident": Incident}[kind], ident)
    # An incident belongs to the universe it happened in; a member or a set to its own.
    if row is None or row.universe_id != universe_id:
        raise ApiError(404, "depot_target_not_found", f"No such {kind} in this universe")
    if kind == "member":
        label = row.display_name
    elif kind == "set":
        label = row.name
    else:
        label = f"{row.type.value} {row.location_text or ''}".strip()
    return {"kind": kind, "id": str(ident), "label": label}


@router.post("", status_code=201)
async def create_depot_batch(
    current_user: CurrentUser,
    session: Annotated[AsyncSession, Depends(get_session)],
    universe_id: uuid.UUID = Form(...),
    files: list[UploadFile] | None = File(None),
    note: str = Form(""),
    member_id: Optional[uuid.UUID] = Form(None),
    set_id: Optional[uuid.UUID] = Form(None),
    incident_id: Optional[uuid.UUID] = Form(None),
):
    """Accept a batch into `settings.depot_dir`.

    Each batch gets its own timestamped directory holding the files plus a
    `meta.json` with who sent them, what they said and the original filenames
    (which often carry the only clue about where a capture came from). A batch may
    also be a note alone, with no file.
    """
    depot = settings.depot_dir
    if depot is None:
        raise ApiError(503, "depot_closed", "The drop box is not configured")

    files = files or []
    note = note.strip()
    if not files and not note:
        raise ApiError(400, "depot_empty", "Neither a file nor a note: nothing to send")
    if len(files) > MAX_FILES:
        raise ApiError(400, "depot_too_many", f"At most {MAX_FILES} files per batch")

    universe = await session.get(Universe, universe_id)
    if universe is None:
        raise ApiError(404, "universe_not_found", "No such universe")
    about = await _about(session, universe_id, member_id, set_id, incident_id)

    stamp = datetime.now(UTC)
    batch = f"{stamp:%Y-%m-%d_%H%M%S}-{secrets.token_hex(3)}"
    dest = depot / batch
    dest.mkdir(parents=True, exist_ok=False)

    written: list[dict] = []
    total = 0
    try:
        for index, upload in enumerate(files, start=1):
            shown = upload.filename or "?"
            ext = Path(Path(upload.filename or "").name).suffix.lower()
            sniff = KIND_BY_EXT.get(ext)
            if sniff is None:
                raise ApiError(
                    415, "unsupported_type", f"Format not accepted: {shown} (images, PDF, video)"
                )

            target = dest / f"{index:02d}-{_safe_stem(upload.filename or '')}{ext}"
            size = 0
            head = b""
            with target.open("wb") as fh:
                # 1 MB at a time, so a large video never sits in memory (the
                # service is capped at 768M).
                while chunk := await upload.read(CHUNK):
                    if not head:
                        head = chunk[:16]
                        if not sniff(head):
                            raise ApiError(
                                415, "unsupported_type", f"Not what its extension says: {shown}"
                            )
                    size += len(chunk)
                    total += len(chunk)
                    if size > MAX_FILE_BYTES:
                        raise ApiError(
                            413,
                            "file_too_large",
                            f"{shown} exceeds {MAX_FILE_BYTES // (1024 * 1024)} MB",
                        )
                    if total > MAX_BATCH_BYTES:
                        raise ApiError(
                            413,
                            "batch_too_large",
                            f"Batch too large (max {MAX_BATCH_BYTES // (1024 * 1024)} MB)",
                        )
                    await run_in_threadpool(fh.write, chunk)

            if size == 0:
                raise ApiError(400, "empty_file", f"Empty file: {shown}")

            written.append(
                {
                    "stored_as": target.name,
                    "original_name": upload.filename,
                    "content_type": upload.content_type,
                    "bytes": size,
                }
            )

        meta = {
            "batch": batch,
            "received_at": stamp.isoformat(),
            "sender": current_user.email,
            "universe": universe.slug,
            "universe_id": str(universe_id),
            "note": note[:MAX_NOTE] or None,
            "about": about,
            "files": written,
            "total_bytes": total,
        }
        (dest / "meta.json").write_text(
            json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        _append_journal(depot, meta)
    except BaseException:
        # A half-written batch is worse than none: triage would take it for a
        # complete one.
        for leftover in sorted(dest.iterdir(), reverse=True):
            leftover.unlink(missing_ok=True)
        dest.rmdir()
        raise

    return {"ok": True, "batch": batch, "files": len(written), "bytes": total}
