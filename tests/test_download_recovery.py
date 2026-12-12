import json
import sqlite3
from contextlib import closing
from dataclasses import asdict

from test_archive_progress import client_for, run_sql
from test_archive_routes import seed_archive_targets
from test_download_policy import item

from douyin_archive.archive_progress import ArchiveProgressService
from douyin_archive.db import Database
from douyin_archive.download_policy import DownloadPolicyService
from douyin_archive.provider.normalizers import normalize_page
from douyin_archive.repositories import ArchiveRepository, JobRepository
from douyin_archive.sidecars import load_works
from douyin_archive.topics import extract_topics
from douyin_archive.worker import Worker


def test_skip_keeps_saved_media_finishes_batch_and_allows_explicit_retry(tmp_path, master_key):
    client = client_for(tmp_path, master_key)
    try:
        batch = client.post("/api/archive/missing").json()["batch"]
        run_sql(tmp_path, "UPDATE download_jobs SET status='retry', attempts=3 WHERE remote_id='802'")
        active = client.get("/api/archive/progress").json()["active"]
        assert active["waitingOnRetry"] and active["etaSeconds"] is None
        assert active["speedBps"] == 0
        url = "/api/archive/skip-downloads"
        body = {"itemIds": ["801", "802", "802", "unknown"]}
        assert client.post(url, json=body).json() == {"skipped": 1}
        assert client.post(url, json=body).json() == {"skipped": 0}
        assert client.get("/api/archive/progress").json()["active"] is None
        assert client.get("/api/archive/missing").json()["missing"] == 0
        assert client.get("/api/items/801").json()["local"]["state"] == "downloaded"
        assert client.get("/api/items/802").json()["local"]["state"] == "skipped"
        assert client.get(f"/api/archive/batches/{batch['id']}").json()["status"] == "completed"
        assert client.post("/api/archive/items/802").is_success
        assert client.get("/api/jobs").json()["summary"]["pending"] == 1
        run_sql(tmp_path, "UPDATE download_jobs SET status='running' WHERE remote_id='802'")
        assert client.post(url, json=body).json() == {"skipped": 0}
        run_sql(tmp_path, "UPDATE download_jobs SET status='failed' WHERE remote_id='802'")
        assert client.post(url, json=body).json() == {"skipped": 1}
        assert client.get("/api/archive/progress").json()["failedTotal"] == 0
    finally:
        client.__exit__(None, None, None)


async def test_same_work_reuses_job_and_automatic_sources_respect_skip(tmp_path):
    db = await Database(tmp_path / "jobs.sqlite").open()
    try:
        jobs = JobRepository(db)
        policy = DownloadPolicyService(db, jobs)
        await ArchiveRepository(db).upsert_item(
            remote_id="734", author_name="作者", description="一条作品", item_type="video"
        )
        payload = asdict(item("734"))
        first = await policy.record_intent("734", "source", "account:likes", payload)
        await jobs.complete(first.id)
        shared = await policy.record_intent("734", "creator", "creator-1", payload)
        assert shared.id == first.id and shared.status == "completed"
        assert await jobs.count() == 1 and await jobs.claim_next(worker_id="w") is None
        assert len(await db.fetchall("SELECT * FROM download_intents")) == 2
        await jobs.fail_terminal(first.id, "MEDIA_GONE")
        assert (await policy.record_intent("734", "creator", "creator-1", payload)).status == "failed"
        assert await ArchiveProgressService(db).skip_downloads(["734"]) == 1
        assert not await jobs.refresh_links("734", payload)
        assert await policy.record_intent("734", "creator", "creator-1", payload) is None
        assert await policy.record_intent("734", "source", "account:likes", payload) is None
        assert await jobs.claim_next(worker_id="w") is None
    finally:
        await db.close()


async def test_generic_error_stops_after_five_attempts(tmp_path):
    async def broken(_job):
        raise ValueError("bad payload")

    db = await Database(tmp_path / "jobs.sqlite").open()
    try:
        jobs = JobRepository(db)
        job = await jobs.enqueue_unique("download", "734", {})
        worker = Worker(jobs, broken, worker_id="test")
        for attempt in range(1, 6):
            await db.execute("UPDATE download_jobs SET next_attempt_at=0")
            assert await worker.run_once()
            current = await jobs.get(job.id)
            assert current.status == ("failed" if attempt == 5 else "retry")
        assert current.attempts == 5 and current.last_error_code == "DOWNLOAD_FAILED"
        assert not await worker.run_once()
    finally:
        await db.close()


async def test_upgrade_of_endless_retry_and_caption_backfill(tmp_path):
    await seed_archive_targets(tmp_path)
    path = tmp_path / "data/archive.sqlite3"
    with closing(sqlite3.connect(path)) as conn:
        conn.execute("DELETE FROM schema_migrations WHERE version >= '028'")
        conn.execute(
            "UPDATE download_jobs SET status='retry',attempts=7,last_error_code='DOWNLOAD_FAILED'"
        )
        conn.execute("UPDATE items SET description='海边#日落#旅行，＃日落 https://test.com/#fragment'")
        conn.execute("INSERT INTO item_tags VALUES ('734','周末',1)")
        conn.commit()
    db = await Database(path).open()
    try:
        job = await JobRepository(db).get_by_key("download", "734")
        assert job.status == "failed" and job.attempts == 7
        work = (await load_works(db, ["734"]))["734"]
        assert work["tags"] == ["日落", "旅行", "周末"] and work["user_tags"] == ["周末"]
        await ArchiveRepository(db).upsert_item(
            remote_id="734", author_name="作者", description="海边", item_type="video",
            metadata={"hashtags": [], "width": 1280},
        )
        data = json.loads((await db.fetchone("SELECT metadata_json FROM items"))[0])
        assert data == {"hashtags": ["日落", "旅行"], "width": 1280}
    finally:
        await db.close()


def test_topics_search_and_manual_labels_are_independent(tmp_path, master_key):
    assert extract_topics(
        {"text_extra": [{"hashtag_name": "#出发"}, {"hashtag_name": None}],
         "cha_list": [{"cha_name": "出发"}, {"cha_name": "旅行"}]}, ""
    ) == ("出发", "旅行")
    remote = normalize_page({"aweme_list": [{
        "aweme_id": "801", "desc": "周末#海边 #看日落 #海边", "author": {"nickname": "小鹿"},
        "video": {"play_addr": {"url_list": ["https://media.test/1.mp4"]}},
    }]}).items[0]
    assert remote.hashtags == ("海边", "看日落")
    client = client_for(tmp_path, master_key)
    try:
        run_sql(tmp_path, "UPDATE items SET metadata_json=? WHERE remote_id='801'",
                (json.dumps({"hashtags": remote.hashtags}, ensure_ascii=False),))
        assert client.put("/api/items/801/tags", json={"tags": ["海边", "我的"]}).is_success
        tags = {t["tag"]: t["itemCount"] for t in client.get("/api/tags").json()["items"]}
        assert tags == {"海边": 1, "看日落": 1, "我的": 1}
        assert client.put("/api/items/801/tags", json={"tags": []}).is_success
        for query in ("tag=海边", "search=海边", "search=看日落"):
            assert [i["awemeId"] for i in client.get("/api/feed?" + query).json()["items"]] == ["801"]
        assert not client.get("/api/feed?tag=海").json()["items"]
    finally:
        client.__exit__(None, None, None)
