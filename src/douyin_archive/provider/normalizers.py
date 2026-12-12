from __future__ import annotations

import mimetypes
from collections.abc import Iterable
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import urlparse

from ..models import MediaAsset, RemoteItem
from ..topics import extract_topics
from .base import RateLimited, RemoteCollection, RemotePage, SessionExpired

SESSION_EXPIRED_CODES = {8, 1009}


def _status_code(payload: dict[str, Any]) -> int:
    raw = payload.get("status_code", payload.get("statusCode", 0))
    try:
        return int(raw)
    except (TypeError, ValueError):
        return 0


def _check_status(payload: dict[str, Any]) -> None:
    status = _status_code(payload)
    if status in SESSION_EXPIRED_CODES:
        raise SessionExpired("Douyin session is no longer valid")
    if status == 429:
        raise RateLimited("Douyin requested a cooldown")


def _envelope(payload: dict[str, Any]) -> dict[str, Any]:
    nested = payload.get("data")
    return nested if isinstance(nested, dict) else payload


def _first_list(payload: dict[str, Any], keys: Iterable[str]) -> list[dict[str, Any]]:
    for key in keys:
        value = payload.get(key)
        if isinstance(value, list):
            return [item for item in value if isinstance(item, dict)]
    return []


def normalize_collections(payload: dict[str, Any]) -> list[RemoteCollection]:
    _check_status(payload)
    data = _envelope(payload)
    records = _first_list(data, ("collects_list", "mix_infos", "mix_list", "collections", "items"))
    result: list[RemoteCollection] = []
    for record in records:
        remote_id = record.get(
            "collects_id_str",
            record.get(
                "collects_id",
                record.get("mix_id", record.get("id", record.get("collection_id"))),
            ),
        )
        name = record.get(
            "collects_name",
            record.get("mix_name", record.get("name", record.get("title"))),
        )
        if remote_id is None or not str(name or "").strip():
            continue
        statistics = record.get("statis") if isinstance(record.get("statis"), dict) else {}
        raw_count = statistics.get(
            "aweme_count", record.get("aweme_count", record.get("item_count"))
        )
        try:
            count = int(raw_count) if raw_count is not None else None
        except (TypeError, ValueError):
            count = None
        result.append(RemoteCollection(str(remote_id), str(name).strip(), count))
    return result


def _asset_url(container: Any) -> tuple[str | None, int | None]:
    if not isinstance(container, dict):
        return None, None
    urls = container.get("url_list", container.get("urlList", []))
    url = next((str(value) for value in urls if value), None) if isinstance(urls, list) else None
    raw_size = container.get("data_size", container.get("size"))
    try:
        size = int(raw_size) if raw_size is not None else None
    except (TypeError, ValueError):
        size = None
    return url, size


# Douyin's own player endpoint: given a video's uri it redirects to a freshly
# signed CDN link, so a queued download never meets an expired signature. The
# signed links in list answers expire within hours, and some list answers now
# carry "web-prime" links that refuse every client outside Douyin's page.
STABLE_PLAY_ENDPOINT = "https://www.douyin.com/aweme/v1/play/"


def stable_play_url(address: Any) -> str | None:
    if not isinstance(address, dict):
        return None
    uri = str(address.get("uri") or "").strip()
    # Galleries carry their soundtrack here; that uri is already a full URL.
    if not uri or "/" in uri or not uri.isascii() or not uri.replace("_", "").isalnum():
        return None
    return f"{STABLE_PLAY_ENDPOINT}?video_id={uri}&ratio=1080p&line=0"


def is_stable_play_url(url: str) -> bool:
    return url.startswith(STABLE_PLAY_ENDPOINT + "?")


def _first_cover(video: dict[str, Any]) -> str | None:
    for cover_key in ("cover", "origin_cover", "originCover", "dynamic_cover"):
        cover_url, _ = _asset_url(video.get(cover_key))
        if cover_url:
            return cover_url
    return None


def _guess_mime(url: str, fallback: str) -> str:
    suffix = PurePosixPath(urlparse(url).path).suffix.lower()
    guessed = mimetypes.types_map.get(suffix)
    return guessed or fallback


def _normalize_item(record: dict[str, Any]) -> RemoteItem | None:
    remote_id = record.get("aweme_id", record.get("id"))
    if remote_id is None:
        return None
    remote_id = str(remote_id)
    author = record.get("author") if isinstance(record.get("author"), dict) else {}
    author_name = str(author.get("nickname", author.get("name", "未知作者"))).strip()
    creator_id = author.get("sec_uid", author.get("secUid", author.get("uid")))
    creator_unique_id = author.get("unique_id", author.get("uniqueId"))
    avatar = author.get("avatar_thumb", author.get("avatarThumb"))
    creator_avatar_url, _ = _asset_url(avatar)

    def optional_int(value: object) -> int | None:
        try:
            return int(value) if value is not None else None
        except (TypeError, ValueError):
            return None

    description = str(record.get("desc", record.get("description", ""))).strip()
    raw_published = record.get("create_time", record.get("published_at"))
    try:
        published_at = int(raw_published) if raw_published is not None else None
    except (TypeError, ValueError):
        published_at = None

    assets: list[MediaAsset] = []
    cover_url: str | None = None
    duration_ms: int | None = None
    width: int | None = None
    height: int | None = None
    video = record.get("video") if isinstance(record.get("video"), dict) else {}
    images = record.get("images")
    if isinstance(images, list) and images:
        item_type = "gallery"
        for index, image in enumerate(images):
            url, size = _asset_url(image)
            if url:
                assets.append(
                    MediaAsset(
                        remote_id,
                        index,
                        "image",
                        url,
                        _guess_mime(url, "image/jpeg"),
                        size,
                    )
                )
        # Douyin's small thumbnail when it sends one, else the first full image.
        cover_url = _first_cover(video) or (assets[0].url if assets else None)
    else:
        item_type = "video"
        address = video.get("play_addr", video.get("playAddr"))
        url, size = _asset_url(address)
        stable = stable_play_url(address)
        if stable:
            # The player endpoint picks the rendition itself, so the list's
            # byte count may describe another one; trust the response instead.
            url, size = stable, None
        if url:
            assets.append(MediaAsset(remote_id, 0, "video", url, "video/mp4", size))
        cover_url = _first_cover(video)
        duration_ms = optional_int(video.get("duration", record.get("duration")))
        width = optional_int(video.get("width"))
        height = optional_int(video.get("height"))

    raw_statistics = record.get("statistics") if isinstance(record.get("statistics"), dict) else {}
    statistics = {
        public_key: value
        for public_key, remote_key in (
            ("playCount", "play_count"),
            ("diggCount", "digg_count"),
            ("commentCount", "comment_count"),
            ("collectCount", "collect_count"),
            ("shareCount", "share_count"),
        )
        if (value := optional_int(raw_statistics.get(remote_key))) is not None
    }
    hashtags = extract_topics(record, description)
    raw_music = record.get("music") if isinstance(record.get("music"), dict) else None
    music = None
    if raw_music is not None:
        music = {
            "id": str(raw_music.get("mid", raw_music.get("id", ""))),
            "title": str(raw_music.get("title", "")),
            "author": str(raw_music.get("author", "")),
        }

    return RemoteItem(
        remote_id=remote_id,
        author_name=author_name or "未知作者",
        description=description,
        item_type=item_type,
        published_at=published_at,
        assets=tuple(assets),
        creator_id=str(creator_id) if creator_id else None,
        creator_unique_id=str(creator_unique_id) if creator_unique_id else None,
        creator_avatar_url=creator_avatar_url,
        creator_follower_count=optional_int(
            author.get("follower_count", author.get("followerCount"))
        ),
        creator_post_count=optional_int(author.get("aweme_count", author.get("awemeCount"))),
        cover_url=cover_url,
        duration_ms=duration_ms,
        width=width,
        height=height,
        statistics=statistics,
        source_url=f"https://www.douyin.com/{'note' if item_type == 'gallery' else 'video'}/{remote_id}",
        hashtags=hashtags,
        music=music,
    )


def normalize_page(payload: dict[str, Any]) -> RemotePage:
    _check_status(payload)
    data = _envelope(payload)
    records = _first_list(data, ("aweme_list", "items", "awemes"))
    items = tuple(item for record in records if (item := _normalize_item(record)) is not None)
    cursor = data.get("cursor", data.get("max_cursor", data.get("nextCursor")))
    raw_more = data.get("has_more", data.get("hasMore", False))
    return RemotePage(
        items=items,
        next_cursor=str(cursor) if cursor is not None else None,
        has_more=bool(raw_more),
    )
