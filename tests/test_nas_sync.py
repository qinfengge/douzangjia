import asyncio
import os
import sqlite3
from contextlib import closing

import pytest
from test_archive_routes import build_client, mutation_headers
from test_creator_sync import CreatorProvider
from test_provider_douyin_browser import FakeCoordinator, FakePage
from test_runtime import FakeAuth, FakeBrowserCoordinator, FakeSource

from douyin_archive.archive_repository import ArchiveBatchRepository, CreatorSubscription
from douyin_archive.archive_service import ArchiveService
from douyin_archive.config import Settings
from douyin_archive.creator_sync import CreatorSyncService
from douyin_archive.db import Database
from douyin_archive.download_policy import DownloadPolicyService
from douyin_archive.integrity import ArchiveVerifier
from douyin_archive.library_scope import library_item_ids_sql
from douyin_archive.provider.douyin import PlaywrightDouyinSource
from douyin_archive.repositories import ArchiveRepository, JobRepository
from douyin_archive.runtime import RuntimeSyncCoordinator
from douyin_archive.scheduler import daytime_job


@pytest.fixture
def client(tmp_path, master_key):
    app = build_client(tmp_path, master_key)
    try:
        yield app
    finally:
        app.__exit__(None, None, None)


def test_subscription_rules_roundtrip_and_no_implicit_replacement(client):
    headers = mutation_headers(client)
    url = "/api/creator-subscriptions"
    payload = {
        "profiles": ["https://www.douyin.com/user/creator-1?from=web", "creator-1", "creator-2"],
        "enabled": True,
        "scanIntervalSeconds": 1800,
        "archiveNewItems": False,
        "maxItems": 10,
        "mediaType": "gallery",
        "priority": 150,
    }
    assert client.post(url, json=payload).status_code == 403
    assert client.post(url, headers=headers, json=payload).json() == {"added": 2}
    assert client.post(url, headers=headers, json={**payload, "maxItems": 50}).json() == {
        "added": 0
    }
    invalid = {**payload, "profiles": ["creator-3", "https://example.org/user/creator-4"]}
    assert client.post(url, headers=headers, json=invalid).status_code == 400
    rows = client.get(url).json()["items"]
    assert len(rows) == 2 and all(row["maxItems"] == 10 for row in rows)
    value = client.put(url + "/creator-1", headers=headers, json={"enabled": False}).json()
    assert value["mediaType"] == "gallery" and value["nextScanAt"] is None
    assert client.delete(url + "/creator-1", headers=headers).is_success
    assert len(client.get("/api/feed").json()["items"]) == 1
    assert len(client.get(url).json()["items"]) == 1


def test_subscription_shares_creator_identity_and_keeps_unknown_profiles(client, tmp_path):
    url = "/api/creator-subscriptions"
    with closing(sqlite3.connect(tmp_path / "data/archive.sqlite3")) as conn:
        conn.execute(
            "UPDATE creators SET unique_id='travel-id', avatar_url='https://cdn.test/avatar.jpg' "
            "WHERE remote_id='creator-1'"
        )
        conn.commit()
    payload = {"profiles": ["creator-1", "creator-2"], "enabled": True}
    assert client.post(url, headers=mutation_headers(client), json=payload).is_success
    rows = {row["creatorId"]: row for row in client.get(url).json()["items"]}
    profile = client.get("/api/creators/creator-1").json()
    assert rows["creator-1"]["avatarUrl"] == profile["avatarUrl"] == "/api/creators/creator-1/avatar"
    assert rows["creator-1"]["uniqueId"] == "travel-id"
    assert rows["creator-2"]["avatarUrl"] is None
    assert rows["creator-2"]["nickname"] == "creator-2"


def test_subscription_uses_preserved_avatar_for_closed_account(client, tmp_path):
    url = "/api/creator-subscriptions"
    payload = {"profiles": ["creator-1"], "enabled": True}
    assert client.post(url, headers=mutation_headers(client), json=payload).is_success
    with closing(sqlite3.connect(tmp_path / "data/archive.sqlite3")) as conn:
        conn.execute(
            "UPDATE creators SET archive_status='deactivated', nickname='该用户已注销' "
            "WHERE remote_id='creator-1'"
        )
        snapshot = conn.execute(
            "INSERT INTO creator_snapshots (creator_id,fingerprint,nickname,avatar_path,source,"
            "first_seen_at,last_seen_at) VALUES ('creator-1','saved','曾经的名字',"
            "'cache/creators/saved.jpg','sync',1,1)"
        ).lastrowid
        conn.commit()
    row = client.get(url).json()["items"][0]
    assert row["nickname"] == "曾经的名字"
    assert row["avatarUrl"] == f"/api/creators/creator-1/snapshots/{snapshot}/avatar"
    assert row["avatarUrl"] == client.get("/api/creators/creator-1").json()["avatarUrl"]


def test_local_trash_blocks_requeue_repair_and_restores(client, tmp_path):
    headers = mutation_headers(client)
    path = tmp_path / "data/archive.sqlite3"
    with closing(sqlite3.connect(path)) as conn:
        conn.execute(
            "INSERT INTO media_files(item_id,asset_index,media_type,relative_path,status,created_at,updated_at) "
            "VALUES ('734',0,'video','objects/734/000.mp4','ready',1,1)"
        )
        conn.commit()
    assert client.post("/api/trash", headers=headers, json={"creatorId": "creator-1"}).json() == {
        "removed": 1
    }
    assert not client.get("/api/feed").json()["items"]
    assert not client.get("/api/feed?sourceId=favorite_collection:1001").json()["items"]
    assert client.get("/api/items/734").status_code == 404
    assert client.get("/api/trash").json()["items"][0]["id"] == "734"

    async def retry():
        db = await Database(path).open()
        try:
            assert (
                await DownloadPolicyService(db).record_intent("734", "source", "likes", {}) is None
            )
            assert not await ArchiveVerifier(db, tmp_path).run_presence_pass()
            await db.execute("UPDATE download_jobs SET status='pending'")
            assert await JobRepository(db).claim_next(worker_id="test") is None
        finally:
            await db.close()

    asyncio.run(retry())
    assert client.post("/api/trash/734/restore", headers=headers).is_success
    assert len(client.get("/api/feed").json()["items"]) == 1


def test_purge_requires_trash_and_only_removes_verified_links(client, tmp_path):
    headers = mutation_headers(client)
    obj = tmp_path / "objects/734/000.mp4"
    obj.parent.mkdir(parents=True)
    obj.write_bytes(b"sample")
    link = tmp_path / "library/test/title_734.mp4"
    link.parent.mkdir(parents=True)
    os.link(obj, link)
    other = link.with_name("other_765.mp4")
    os.link(obj, other)
    unrelated = link.with_name("unrelated_734.mp4")
    unrelated.write_bytes(b"other")
    with closing(sqlite3.connect(tmp_path / "data/archive.sqlite3")) as db:
        db.execute(
            "INSERT INTO media_files(item_id,asset_index,media_type,relative_path,status,created_at,updated_at) "
            "VALUES ('734',0,'video','objects/734/000.mp4','ready',1,1)"
        )
        db.commit()
    assert client.delete("/api/trash/734", headers=headers).status_code == 404
    assert client.post("/api/trash", headers=headers, json={"itemIds": ["734"]}).is_success
    assert obj.exists() and link.exists()
    assert client.delete("/api/trash/734", headers=headers).is_success
    assert not obj.exists() and not link.exists()
    assert other.read_bytes() == b"sample" and unrelated.read_bytes() == b"other"
    assert client.get("/api/trash").json()["items"][0]["purgedAt"] > 0
    assert client.post("/api/archive/items/734", headers=headers).status_code == 404


def test_running_download_refuses_whole_selection(client, tmp_path):
    with closing(sqlite3.connect(tmp_path / "data/archive.sqlite3")) as db:
        db.execute("UPDATE download_jobs SET status='running'")
        db.commit()
    assert (
        client.post(
            "/api/trash", headers=mutation_headers(client), json={"itemIds": ["734"]}
        ).status_code
        == 409
    )
    assert not client.get("/api/trash").json()["items"]


async def test_metadata_only_creator_batch_visible_and_manually_downloadable(tmp_path):
    db = await Database(tmp_path / "library.sqlite3").open()
    try:
        batches, jobs = ArchiveBatchRepository(db), JobRepository(db)
        cid = "creator-sec-uid"
        batch = await batches.create_batch("creator", cid)
        await batches.set_status(batch.id, "discovering")
        assert (await batches.refresh_batch(batch.id)).status == "discovering"
        rule = CreatorSubscription(cid, True, 900, False, None, None, None, max_items=1)
        result = await CreatorSyncService(
            CreatorProvider(), ArchiveRepository(db), jobs, batches
        ).run(cid, batch.id, full_scan=True, archive_new_items=False, rule=rule)
        assert result.status == "completed" and result.completed_count == 0
        assert await jobs.count() == 0
        assert [row[0] for row in await db.fetchall(library_item_ids_sql())] == ["post-2"]
        await ArchiveService(db, jobs).archive_item("post-2")
        assert await jobs.count() == 1
    finally:
        await db.close()


async def test_creator_response_only_fetches_incomplete_details():
    source = PlaywrightDouyinSource(FakeCoordinator())
    calls = []

    def record(key, uid="creator-1"):
        return {
            "aweme_id": key,
            "author": {"sec_uid": uid, "nickname": "Test"},
            "video": {"play_addr": {"url_list": ["https://media.test/" + key]}},
        }

    class Response:
        url = "https://www.douyin.com/aweme/v1/web/aweme/post/?cursor=0"

        @property
        def headers(self):
            return {"content-type": "application/json"}

        async def json(self):
            return {
                "aweme_list": [record("1"), record("1"), {"aweme_id": "2"}, record("3", "other")],
                "has_more": 0,
            }

    class Page(FakePage):
        async def goto(self, url, **kwargs):
            await source._capture_response(Response())

        async def evaluate(self, script, arguments=None):
            assert "__yingcangFetchDetails" in script
            calls.append(arguments["ids"])
            return {"aweme_list": [record("2")]}

    source._page = Page()
    pages = [page async for page in source.iter_creator_raw_pages("creator-1")]
    assert [item["aweme_id"] for item in pages[0]["aweme_list"]] == ["1", "2"]
    assert calls == [["2"]]


async def test_automatic_sync_pauses_after_committed_page_then_retries_full(
    tmp_path, master_key, monkeypatch
):
    db = await Database(tmp_path / "sync.sqlite3").open()
    quiet = False

    class SlowSource(FakeSource):
        async def iter_raw_pages(self, remote_id):
            nonlocal quiet
            async for page in super().iter_raw_pages(remote_id):
                quiet = True
                yield {**page, "has_more": True}

    monkeypatch.setattr("douyin_archive.scheduler.in_quiet_hours", lambda _: quiet)
    try:
        sync = RuntimeSyncCoordinator(
            db,
            ArchiveRepository(db),
            JobRepository(db),
            FakeAuth(),
            FakeBrowserCoordinator(),
            source_factory=SlowSource,
        )
        job = daytime_job(
            Settings(archive_root=tmp_path, master_key=master_key), sync.run_full, "test"
        )
        result = await job()
        assert result.status == "paused" and result.discovered == 1
        assert await db.fetchone("SELECT 1 FROM items WHERE remote_id='734'")
        assert await job() is None
        quiet = False
        sync.source_factory = FakeSource
        assert (await sync.run_incremental()).status == "completed"
        assert (await db.fetchone("SELECT mode FROM sync_runs ORDER BY id DESC LIMIT 1"))[
            0
        ] == "full"
    finally:
        await db.close()


def test_quiet_settings_api(client):
    headers = mutation_headers(client)
    values = {"quiet_hours_enabled": True, "quiet_hours_start": "23:15", "quiet_hours_end": "07:45"}
    assert client.put("/api/settings", headers=headers, json=values).is_success
    assert (
        client.put(
            "/api/settings", headers=headers, json={"quiet_hours_start": "25:00"}
        ).status_code
        == 400
    )
    assert client.get("/api/settings").json()["values"].items() >= values.items()


async def test_final_response_during_page_write_is_not_lost():
    source = PlaywrightDouyinSource(FakeCoordinator())
    source._begin_discovery("/aweme/v1/web/aweme/favorite")
    source._response_ids.update(dict.fromkeys(str(n) for n in range(20)))
    source._more = True
    pages = source._iter_visible_item_id_batches(known_ids=None, full_scan=True)
    assert len(await anext(pages)) == 20
    source._response_ids["999"] = None
    source._more = False
    assert [page async for page in pages] == [["999"]]
