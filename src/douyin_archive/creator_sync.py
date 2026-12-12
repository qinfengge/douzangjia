from __future__ import annotations

import json
from dataclasses import asdict
from typing import Protocol

from .archive_repository import ArchiveBatch, ArchiveBatchRepository, CreatorSubscription
from .download_policy import DownloadPolicyService
from .library_models import CreatorRecord
from .library_repository import LibraryRepository
from .provider.base import ProviderChanged
from .remote_availability import RemoteAvailabilityService
from .repositories import ArchiveRepository, JobRepository
from .scheduler import QuietPause, check_window


class CreatorDiscoveryProvider(Protocol):
    def iter_creator_pages(self, creator_id: str, *, full_scan: bool): ...


class CreatorSyncService:
    def __init__(
        self,
        provider: CreatorDiscoveryProvider,
        archive: ArchiveRepository,
        jobs: JobRepository,
        batches: ArchiveBatchRepository,
        download_policy: DownloadPolicyService | None = None,
    ) -> None:
        self.provider = provider
        self.archive = archive
        self.jobs = jobs
        self.batches = batches
        self.library = LibraryRepository(archive.db)
        self.download_policy = download_policy or DownloadPolicyService(archive.db, jobs)
        self.remote_availability = RemoteAvailabilityService(archive.db)

    async def run(
        self,
        creator_id: str,
        batch_id: int,
        *,
        full_scan: bool,
        archive_new_items: bool,
        rule: CreatorSubscription | None = None,
    ) -> ArchiveBatch:
        await self.batches.set_status(batch_id, "discovering")
        seen: set[str] = set()
        matched = 0
        db = self.archive.db
        try:
            async for page in self.provider.iter_creator_pages(creator_id, full_scan=full_scan):
                async with db.transaction(immediate=True):
                    current = await self.batches.get_batch(batch_id)
                    if current and current.status != "discovering":
                        return current
                    for item in page.items:
                        if item.creator_id != creator_id or item.remote_id in seen:
                            continue
                        seen.add(item.remote_id)
                        if rule and (
                            rule.media_type not in ("all", item.item_type)
                            or (rule.since is not None and (item.published_at or 0) < rule.since)
                        ):
                            continue
                        if rule and rule.max_items and matched >= rule.max_items:
                            break
                        if await db.fetchone(
                            "SELECT 1 FROM local_removals WHERE item_id=?", (item.remote_id,)
                        ):
                            continue
                        matched += 1
                        await self.library.upsert_creator(
                            CreatorRecord(
                                remote_id=creator_id,
                                nickname=item.author_name,
                                unique_id=item.creator_unique_id,
                                avatar_url=item.creator_avatar_url,
                                follower_count=item.creator_follower_count,
                                post_count=item.creator_post_count,
                            )
                        )
                        await self.archive.upsert_item(
                            remote_id=item.remote_id,
                            author_name=item.author_name,
                            description=item.description,
                            item_type=item.item_type,
                            published_at=item.published_at,
                            creator_id=creator_id,
                            cover_url=item.cover_url,
                            duration_ms=item.duration_ms,
                            statistics=item.statistics,
                            source_url=item.source_url,
                            metadata={
                                "hashtags": list(item.hashtags),
                                "music": item.music,
                                "width": item.width,
                                "height": item.height,
                            },
                        )
                        payload = asdict(item)
                        await db.execute(
                            "INSERT INTO creator_works(item_id,creator_id,metadata_json) VALUES(?,?,?) "
                            "ON CONFLICT(item_id) DO UPDATE SET metadata_json=excluded.metadata_json, "
                            "creator_id=excluded.creator_id",
                            (item.remote_id, creator_id, json.dumps(payload, ensure_ascii=False)),
                        )
                        await self.remote_availability.record(item.remote_id, "OK")
                        job = None
                        if archive_new_items and item.assets:
                            job = await self.download_policy.record_intent(
                                item.remote_id,
                                "creator",
                                creator_id,
                                payload,
                            )
                        if job is not None:
                            await db.execute(
                                "UPDATE download_jobs SET batch_id=?, priority=MAX(priority, ?) WHERE id=?",
                                (batch_id, rule.priority if rule else 100, job.id),
                            )
                        await self.batches.add_item(
                            batch_id, item.remote_id, job_id=job.id if job else None
                        )
                check_window()
                if rule and rule.max_items and matched >= rule.max_items:
                    break
            if full_scan and not seen:
                raise ProviderChanged("No matching works returned by creator page")
        except QuietPause:
            await self.batches.set_status(batch_id, "cancelled", error_code="QUIET_HOURS")
            raise
        except Exception as error:
            await self.batches.set_status(
                batch_id, "failed", error_code=getattr(error, "code", "CREATOR_SYNC_FAILED")
            )
            raise
        await db.execute(
            "UPDATE archive_batches SET status='running' WHERE id=? AND status='discovering'",
            (batch_id,),
        )
        batch = await self.batches.refresh_batch(batch_id)
        if batch is None:
            raise RuntimeError("creator archive batch disappeared")
        return batch
