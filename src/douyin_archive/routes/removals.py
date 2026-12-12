"""Local-only recycle bin. A removal applies to the work across all sources."""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path

from fastapi import APIRouter, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from ..library_scope import library_item_sql
from ..paths import asset_filename, sanitize_segment
from ..storage import ObjectStore

router = APIRouter(prefix="/api/trash")
logger = logging.getLogger(__name__)


class Selection(BaseModel):
    item_ids: list[str] = Field(default_factory=list, alias="itemIds", max_length=2000)
    creator_id: str | None = Field(default=None, alias="creatorId", min_length=1)


def _invalidate(request: Request) -> None:
    state = request.app.state
    state.home_library_counts = state.home_activity = state.archive_progress_cache = None


@router.get("")
async def list_trash(request: Request, offset: int = Query(0, ge=0)):
    rows = await request.app.state.database.fetchall(
        "SELECT r.item_id AS id, i.description, i.author_name AS author, "
        "r.removed_at AS removedAt, r.purged_at AS purgedAt, "
        "(SELECT SUM(byte_size) FROM media_files WHERE item_id=r.item_id) AS bytes "
        "FROM local_removals r JOIN items i ON i.remote_id=r.item_id "
        "ORDER BY r.removed_at DESC, r.item_id LIMIT 51 OFFSET ?",
        (offset,),
    )
    return {"items": [dict(row) for row in rows[:50]], "more": len(rows) > 50}


@router.post("")
async def remove(payload: Selection, request: Request):
    if bool(payload.creator_id) == bool(payload.item_ids):
        return JSONResponse(status_code=400, content={"code": "INVALID_SELECTION"})
    db = request.app.state.database
    async with db.transaction(immediate=True):
        if payload.creator_id:
            where = f"i.creator_id=? AND {library_item_sql('i')}"
            args = [payload.creator_id]
        else:
            where = "i.remote_id IN (" + ",".join("?" for _ in payload.item_ids) + ")"
            args = payload.item_ids
        # IMMEDIATE also serializes worker claims. Do not change any member
        # of a selection if a downloader still owns one of its files.
        if await db.fetchone(
            "SELECT 1 FROM items i JOIN download_jobs j ON j.remote_id=i.remote_id "
            f"WHERE j.kind='download' AND j.status='running' AND {where} LIMIT 1",
            args,
        ):
            return JSONResponse(
                status_code=409,
                content={
                    "code": "DOWNLOAD_RUNNING",
                    "message": "有作品正在下载，请等下载结束后再移除",
                },
            )
        result = await db.execute(
            "INSERT OR IGNORE INTO local_removals(item_id,removed_at,prior_status) "
            "SELECT i.remote_id,unixepoch(),j.status FROM items i LEFT JOIN download_jobs j "
            f"ON j.remote_id=i.remote_id AND j.kind='download' WHERE {where}",
            args,
        )
        await db.execute(
            "UPDATE download_jobs SET status='cancelled',updated_at=unixepoch() "
            "WHERE kind='download' AND status<>'cancelled' "
            "AND remote_id IN (SELECT item_id FROM local_removals)"
        )
    await db.execute("DELETE FROM review_snapshots")
    _invalidate(request)
    return {"removed": result.rowcount}


@router.post("/{item_id}/restore")
async def restore(item_id: str, request: Request):
    db = request.app.state.database
    async with db.transaction(immediate=True):
        row = await db.fetchone("SELECT * FROM local_removals WHERE item_id=?", (item_id,))
        if not row:
            return JSONResponse(status_code=404, content={"code": "NOT_IN_TRASH"})
        if row["purged_at"] == -1:
            return JSONResponse(status_code=409, content={"code": "PURGE_INCOMPLETE"})
        if row["prior_status"] and not row["purged_at"]:
            await db.execute(
                "UPDATE download_jobs SET status=?,updated_at=unixepoch() "
                "WHERE kind='download' AND remote_id=? AND status='cancelled'",
                (row["prior_status"], item_id),
            )
        await db.execute("DELETE FROM local_removals WHERE item_id=?", (item_id,))
        await db.execute("DELETE FROM review_snapshots")
    _invalidate(request)
    return {"ok": True}


def _unlink_media(root: Path, item_id: str, rows: list) -> None:
    """Only unlink canonical objects and their verified managed hard links."""
    store = ObjectStore(root)
    if not item_id or item_id != sanitize_segment(item_id) or ":" in item_id:
        raise ValueError("unsafe item id")
    objects = []
    for row in rows:
        name = asset_filename(row["asset_index"], row["media_type"], row["mime_type"])
        path = store.object_path(item_id, name)
        part = store.part_path(item_id, name)
        if row["relative_path"] and (
            Path(row["relative_path"]).is_absolute() or root / row["relative_path"] != path
        ):
            raise ValueError("unexpected media location")
        if (
            path.resolve() != path
            or part.resolve() != part
            or path.is_symlink()
            or part.is_symlink()
        ):
            raise ValueError("unexpected media link")
        objects.append((path, part))
    if not objects:
        return
    library = root / "library"
    if library.is_dir() and library.resolve() == library:
        for folder in library.iterdir():
            if not folder.is_dir() or folder.resolve() != folder:
                continue
            for link in folder.iterdir():
                if link.is_symlink() or not link.is_file():
                    continue
                for path, _ in objects:
                    suffix = "" if path.stem == "000" else "_" + path.stem
                    if (
                        link.name.endswith(f"_{item_id}{suffix}{path.suffix}")
                        and path.is_file()
                        and path.samefile(link)
                    ):
                        link.unlink()
                        break
    for path, part in objects:
        part.unlink(missing_ok=True)
        path.unlink(missing_ok=True)


@router.delete("/{item_id}")
async def purge(item_id: str, request: Request):
    db = request.app.state.database
    root = request.app.state.settings.archive_root.resolve()
    lock = request.app.state.purge_lock
    async with lock:
        return await _purge_locked(request, db, root, item_id)


async def _purge_locked(request, db, root, item_id):
    # Commit the irreversible state before touching files. A failed or
    # interrupted purge stays blocked and can be retried, never auto-repaired.
    async with db.transaction(immediate=True):
        result = await db.execute(
            "UPDATE local_removals SET purged_at=-1 WHERE item_id=? AND COALESCE(purged_at,0)<=0",
            (item_id,),
        )
        if not result.rowcount:
            return JSONResponse(status_code=404, content={"code": "NOT_IN_TRASH"})
        rows = await db.fetchall("SELECT * FROM media_files WHERE item_id=?", (item_id,))
    try:
        await asyncio.to_thread(_unlink_media, root, item_id, rows)
    except (ValueError, OSError):
        logger.exception("Local media cleanup failed")
        return JSONResponse(
            status_code=409,
            content={"code": "PURGE_FAILED", "message": "清理未完成，请检查文件路径和权限后重试"},
        )
    async with db.transaction(immediate=True):
        await db.execute("DELETE FROM media_files WHERE item_id=?", (item_id,))
        await db.execute(
            "UPDATE local_removals SET purged_at=unixepoch() WHERE item_id=?", (item_id,)
        )
    _invalidate(request)
    return {"ok": True}
