from __future__ import annotations

import asyncio
import logging
import os
import socket
import time
from collections.abc import AsyncIterator, Callable
from contextlib import suppress
from typing import Any, Protocol

import httpx

from .account_health import AccountHealthService, DouyinAccountProfile
from .archive_handler import ArchiveJobHandler
from .archive_repository import ArchiveBatch, ArchiveBatchRepository, CreatorSubscription
from .auth_service import AuthService
from .browser_coordinator import BrowserCoordinator
from .config import Settings
from .creator_archive import (
    CHECK_EVERY_SECONDS as CREATOR_CHECK_EVERY_SECONDS,
)
from .creator_archive import (
    MEDIA_EVERY_SECONDS as CREATOR_MEDIA_EVERY_SECONDS,
)
from .creator_archive import (
    CreatorMediaPreserver,
    CreatorStatusChecker,
    ProfileProbe,
    backfill_snapshots,
    probe_from_payload,
)
from .creator_catalog import SCAN_EVERY_SECONDS as CREATOR_CATALOG_EVERY_SECONDS
from .creator_catalog import CreatorCatalogScanner
from .creator_sync import CreatorSyncService
from .db import Database
from .db_backup import RUN_EVERY_SECONDS as DB_BACKUP_EVERY_SECONDS
from .db_backup import DatabaseBackups
from .diagnostics import log_asyncio_tasks
from .downloader import MediaDownloader
from .integrity import RUN_EVERY_SECONDS as INTEGRITY_EVERY_SECONDS
from .integrity import ArchiveVerifier
from .item_covers import SAVE_EVERY_SECONDS as ITEM_COVER_EVERY_SECONDS
from .item_covers import ItemCoverPreserver
from .library_models import CreatorRecord
from .library_repository import LibraryRepository
from .media_probe import MediaProbe, MediaProbeBackfill
from .media_refresh import RUN_EVERY_SECONDS as MEDIA_REFRESH_EVERY_SECONDS
from .media_refresh import MediaUrlRefresher
from .notifier import NotificationWatcher, Notifier
from .posters import WARM_EVERY_SECONDS, PosterCache, PosterWarmer
from .provider.base import ProviderError, SessionExpired
from .provider.douyin import DouyinProvider, PlaywrightDouyinSource
from .remote_sampler import RUN_EVERY_SECONDS, RemoteCheckSampler
from .repositories import ArchiveRepository, DownloadProgressRepository, JobRepository
from .review import CHECK_EVERY_SECONDS as REVIEW_EVERY_SECONDS
from .review import CollectionReview
from .scheduler import (
    QuietPause,
    check_window,
    configure_scheduler,
    daytime_cron,
    daytime_job,
    in_quiet_hours,
    reschedule_sync,
)
from .settings_store import RuntimeSettings, SettingsStore
from .sidecars import RUN_EVERY_SECONDS as SIDECAR_EVERY_SECONDS
from .sidecars import SidecarWriter
from .storage import CollectionProjector, ObjectStore
from .sync_log import close_sync_log, metrics, open_sync_log
from .sync_service import SyncResult, SyncService
from .telemetry import TelemetrySampler
from .worker import Worker

logger = logging.getLogger(__name__)

DEFAULT_SYNC_RUN_TIMEOUT_SECONDS = 90 * 60
SYNC_TIMEOUT_CODE = "SYNC_TIMEOUT"
# The login check before a run normally answers in seconds. When the browser is
# wedged it never does, and waiting the whole run budget stalled sync for hours.
SYNC_PREPARE_TIMEOUT_SECONDS = 120
BROWSER_STUCK_CODE = "BROWSER_STUCK"
# How long an abandoned run may take to unwind before the lock is given up on it.
SYNC_CANCEL_GRACE_SECONDS = 60


def resize_workers(
    workers: list[Any],
    tasks: list[asyncio.Task[None]],
    make_worker: Callable[[int], Any],
    count: int,
) -> None:
    """Grow or shrink the download pool in place; surplus workers stop after their job."""
    while len(workers) < count:
        worker = make_worker(len(workers))
        workers.append(worker)
        tasks.append(asyncio.create_task(worker.run_forever()))
    while len(workers) > count:
        workers.pop()
        tasks.pop().cancel()


async def start_browser_without_blocking_app(coordinator: Any) -> bool:
    """Launch the shared browser, but keep the web app up if Chromium refuses.

    Browsing the archive must not depend on the browser; syncs call start()
    again and the health banner reports the problem meanwhile.
    """
    try:
        await coordinator.start()
    except Exception:
        logger.exception("Chromium failed to launch at startup; sync will retry later")
        return False
    return True


class CookieLoader(Protocol):
    async def load_cookies(self) -> list[dict[str, object]] | None: ...


class _ExpiredProvider:
    async def list_collections(self):
        raise SessionExpired("Douyin login is required")

    async def iter_collection_pages(self, remote_id: str, *, full_scan: bool):
        if False:  # pragma: no cover - makes this an async iterator
            yield remote_id, full_scan


async def recover_interrupted_sync_runs(database: Database) -> int:
    now = int(time.time())
    cursor = await database.execute(
        "UPDATE sync_runs SET phase='finished', status='failed', "
        "error_code='SYNC_INTERRUPTED', finished_at=? "
        "WHERE status IN ('queued', 'running')",
        (now,),
    )
    await database.execute(
        "UPDATE archive_batches SET status='failed', error_code='SYNC_INTERRUPTED', finished_at=? "
        "WHERE kind='creator' AND status='discovering'", (now,)
    )
    return cursor.rowcount


class RuntimeSyncCoordinator:
    """Build a fresh browser source for each serialized discovery run."""

    def __init__(
        self,
        database: Database,
        archive: ArchiveRepository,
        jobs: JobRepository,
        auth: CookieLoader,
        browser_coordinator: BrowserCoordinator,
        *,
        source_factory: Callable[[], Any] | None = None,
        profile_source_factory: Callable[[], Any] | None = None,
        account_health: AccountHealthService | None = None,
        run_timeout_seconds: float = DEFAULT_SYNC_RUN_TIMEOUT_SECONDS,
        prepare_timeout_seconds: float = SYNC_PREPARE_TIMEOUT_SECONDS,
    ) -> None:
        self.database = database
        self.run_timeout_seconds = run_timeout_seconds
        self.prepare_timeout_seconds = prepare_timeout_seconds
        self.archive = archive
        self.jobs = jobs
        self.auth = auth
        self.browser_coordinator = browser_coordinator
        self.source_factory = source_factory or (
            lambda: PlaywrightDouyinSource(browser_coordinator)
        )
        self.profile_source_factory = profile_source_factory or (
            source_factory
            if source_factory is not None
            else lambda: PlaywrightDouyinSource(
                browser_coordinator, serialized_page=False
            )
        )
        self.account_health = account_health or AccountHealthService(database)
        self._lock = asyncio.Lock()
        self._profile_lock = asyncio.Lock()
        self._tasks: set[asyncio.Task[Any]] = set()

    async def trigger_sync(self, *, full_scan: bool) -> int:
        service = SyncService(_ExpiredProvider(), self.archive, self.jobs)
        run_id = await service.create_run(full_scan=full_scan, status="queued")
        task = asyncio.create_task(self._run(full_scan=full_scan, run_id=run_id))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return run_id

    async def run_incremental(self) -> SyncResult:
        last = await self.database.fetchone(
            "SELECT mode, status FROM sync_runs ORDER BY id DESC LIMIT 1"
        )
        return await self._run(full_scan=bool(last and last["status"] == "paused" and last["mode"] == "full"))

    async def run_full(self) -> SyncResult:
        return await self._run(full_scan=True)

    async def trigger_creator_archive(
        self, creator_id: str, *, full_scan: bool = True, rule: CreatorSubscription | None = None
    ) -> ArchiveBatch:
        batches = ArchiveBatchRepository(self.database)
        async with self.database.transaction(immediate=True):
            batch = await batches.create_batch("creator", creator_id)
            if batch.status != "queued":
                return batch
            await batches.set_status(batch.id, "discovering")
        task = asyncio.create_task(self._scan_creator(creator_id, batch.id, full_scan, rule))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return await batches.get_batch(batch.id) or batch

    async def _scan_creator(
        self, creator_id: str, batch_id: int, full_scan: bool, rule: CreatorSubscription | None
    ) -> None:
        batches = ArchiveBatchRepository(self.database)
        started = time.monotonic()
        try:
            async with asyncio.timeout(self.run_timeout_seconds):
                result = await self._run_creator_archive(
                    creator_id, batch_id, full_scan=full_scan,
                    archive_new_items=rule.archive_new_items if rule else True, rule=rule
                )
            error = result.error_code if result else None
        except QuietPause:
            await batches.set_status(batch_id, "cancelled", error_code="QUIET_HOURS")
            if rule:
                await self.database.execute(
                    "UPDATE creator_subscriptions SET last_error_code='QUIET_HOURS' WHERE creator_id=?",
                    (creator_id,),
                )
            # Leave next_scan_at due so the next daytime tick retries it.
            raise
        except Exception as exc:
            logger.exception("Creator scan failed batch=%d", batch_id)
            error = getattr(exc, "code", "CREATOR_SYNC_FAILED")
            await batches.set_status(batch_id, "failed", error_code=error)
        metrics.info("source=creator batch=%d full=%s error=%s elapsed_ms=%d",
                     batch_id, full_scan, error, (time.monotonic() - started) * 1000)
        if rule:
            await batches.finish_subscription_scan(creator_id, error_code=error)

    async def check_item_availability(self, remote_id: str) -> str:
        async with self._lock:
            cookies = await self.auth.load_cookies()
            authenticated = await self.browser_coordinator.is_douyin_authenticated()
            if not authenticated and cookies:
                await self.browser_coordinator.add_cookies(cookies)
                authenticated = await self.browser_coordinator.is_douyin_authenticated()
            if not authenticated:
                return "DOUYIN_SESSION_EXPIRED"
            source = self.source_factory()
            try:
                return await source.check_item_availability(remote_id)
            except Exception:  # noqa: BLE001 - remote uncertainty must not imply deletion
                return "NETWORK_TIMEOUT"
            finally:
                await source.close()

    async def refresh_creator_profile(self, creator_id: str) -> CreatorRecord:
        async with self._profile_lock:
            await self._require_side_session()
            source = self.profile_source_factory()
            try:
                return await source.fetch_creator_profile(creator_id)
            finally:
                await source.close()

    async def probe_creator_profile(self, creator_id: str) -> ProfileProbe:
        async with self._profile_lock:
            await self._require_side_session()
            source = self.profile_source_factory()
            try:
                return probe_from_payload(await source.fetch_creator_profile_payload(creator_id))
            finally:
                await source.close()

    async def scan_creator_catalog(self, creator_id: str) -> AsyncIterator[list[dict[str, Any]]]:
        async with self._profile_lock:
            await self._require_side_session()
            source = self.profile_source_factory()
            try:
                async for records in source.iter_creator_catalog(creator_id):
                    yield records
            finally:
                await source.close()

    async def fetch_item_records(self, item_ids: list[str]) -> list[dict[str, Any]]:
        """Fresh detail records on a side page, so a long sync never blocks downloads."""
        async with self._profile_lock:
            await self._require_side_session()
            source = self.profile_source_factory()
            try:
                return await source.fetch_item_records(item_ids)
            finally:
                await source.close()

    async def _require_side_session(self) -> None:
        # While a sync holds the main page, probing it would wait for the whole
        # run; the session cookie is the cheap evidence available meanwhile.
        cookie_only = self._lock.locked() and hasattr(
            self.browser_coordinator, "has_douyin_session_cookie"
        )

        async def authenticated() -> bool:
            if cookie_only:
                return await self.browser_coordinator.has_douyin_session_cookie()
            return await self.browser_coordinator.is_douyin_authenticated()

        if await authenticated():
            return
        cookies = await self.auth.load_cookies()
        if cookies:
            await self.browser_coordinator.add_cookies(cookies)
            if await authenticated():
                return
        raise SessionExpired("Douyin login is required")

    async def run_creator_identity_backfill(self) -> bool:
        """Refresh at most one missing public identity per scheduled tick."""
        library = LibraryRepository(self.database)
        creator_id = await library.next_creator_missing_identity(
            retry_after_seconds=86400
        )
        if creator_id is None:
            return False
        try:
            profile = await self.refresh_creator_profile(creator_id)
            await library.upsert_creator(profile)
            account = await self.database.fetchone(
                "SELECT remote_id FROM douyin_account WHERE provider='douyin'"
            )
            if account is not None and str(account["remote_id"]) == profile.remote_id:
                await self.account_health.record_success(
                    DouyinAccountProfile(
                        remote_id=profile.remote_id,
                        nickname=profile.nickname,
                        unique_id=profile.unique_id,
                        avatar_url=profile.avatar_url,
                    ),
                    verified_at=int(time.time()),
                )
        except ProviderError as error:
            await library.record_creator_identity_attempt(
                creator_id, error_code=error.code
            )
            return False
        except Exception:  # noqa: BLE001 - scheduler boundary must stay alive
            await library.record_creator_identity_attempt(
                creator_id, error_code="CREATOR_PROFILE_REFRESH_FAILED"
            )
            return False
        await library.record_creator_identity_attempt(creator_id, error_code=None)
        return bool(profile.unique_id)

    async def _run_creator_archive(
        self,
        creator_id: str,
        batch_id: int,
        *,
        full_scan: bool,
        archive_new_items: bool,
        rule: CreatorSubscription | None = None,
    ) -> ArchiveBatch | None:
        async with self._lock:
            check_window()
            batches = ArchiveBatchRepository(self.database)
            source = None
            cookies = await self.auth.load_cookies()
            authenticated = await self.browser_coordinator.is_douyin_authenticated()
            if not authenticated and cookies:
                await self.browser_coordinator.add_cookies(cookies)
                authenticated = await self.browser_coordinator.is_douyin_authenticated()
            if not authenticated:
                await batches.set_status(batch_id, "failed", error_code="DOUYIN_SESSION_EXPIRED")
                return await batches.get_batch(batch_id)
            try:
                source = self.source_factory()
                known_ids = set()
                if not full_scan and rule and rule.last_scan_at and not rule.last_error_code:
                    rows = await self.database.fetchall(
                        "SELECT item_id FROM creator_works WHERE creator_id=?", (creator_id,)
                    )
                    known_ids = {row["item_id"] for row in rows}
                provider = DouyinProvider(source, known_ids=known_ids)
                return await CreatorSyncService(provider, self.archive, self.jobs, batches).run(
                    creator_id,
                    batch_id,
                    full_scan=full_scan or not known_ids,
                    archive_new_items=archive_new_items, rule=rule,
                )
            finally:
                if source is not None:
                    await source.close()

    async def run_creator_subscriptions(self) -> int:
        batches = ArchiveBatchRepository(self.database)
        subscriptions = await batches.list_due_subscriptions()
        scanned = 0
        for subscription in subscriptions:
            check_window()
            async with self.database.transaction(immediate=True):
                current = await batches.get_subscription(subscription.creator_id)
                if not current or not current.enabled or (current.next_scan_at or 0) > time.time():
                    continue
                batch = await batches.create_batch("creator", current.creator_id)
                if batch.status != "queued":
                    continue
                await batches.set_status(batch.id, "discovering")
            await self._scan_creator(current.creator_id, batch.id, False, current)
            scanned += 1
        return scanned

    async def _run(self, *, full_scan: bool, run_id: int | None = None) -> SyncResult:
        """Run one discovery pass under the sync lock, abandoning it if it hangs.

        A Playwright call that never returns (a wedged page close kept one run
        alive for a whole day) must not hold the lock forever: the run is
        cancelled, recorded as ``SYNC_TIMEOUT`` and the browser discarded so the
        next scheduled run starts from a fresh Chromium.
        """
        async with self._lock:
            check_window()
            task = asyncio.create_task(self._run_locked(full_scan=full_scan, run_id=run_id))
            done, _ = await asyncio.wait({task}, timeout=self.run_timeout_seconds)
            if task in done:
                return task.result()
            logger.error(
                "Sync run exceeded %ss and is being abandoned; relaunching the browser",
                self.run_timeout_seconds,
            )
            # Where every task waits, so the next hang can be traced from the log.
            log_asyncio_tasks()
            task.cancel()
            finished, _ = await asyncio.wait({task}, timeout=SYNC_CANCEL_GRACE_SECONDS)
            if task not in finished:
                logger.error("Abandoned sync run did not unwind; continuing without it")
            else:
                with suppress(BaseException):
                    task.result()
            return await self._abandon_timed_out_run(run_id)

    async def _abandon_timed_out_run(
        self, run_id: int | None, code: str = SYNC_TIMEOUT_CODE
    ) -> SyncResult:
        now = int(time.time())
        if run_id is None:
            row = await self.database.fetchone(
                "SELECT id FROM sync_runs WHERE status='running' ORDER BY id DESC LIMIT 1"
            )
            run_id = int(row["id"]) if row is not None else 0
        await self.database.execute(
            "UPDATE sync_runs SET phase='finished', status='failed', error_code=?, "
            "finished_at=? WHERE status IN ('queued', 'running')",
            (code, now),
        )
        await self.account_health.record_failure(code, checked_at=now)
        discard = getattr(self.browser_coordinator, "discard_stuck", None)
        if discard is not None:
            with suppress(Exception):
                await discard()
        return SyncResult(run_id, "failed", 0, 0, code)

    async def _check_authenticated(self, cookies: Any) -> bool:
        authenticated = await self.browser_coordinator.is_douyin_authenticated()
        if not authenticated and cookies:
            await self.browser_coordinator.add_cookies(cookies)
            authenticated = await self.browser_coordinator.is_douyin_authenticated()
        return authenticated

    async def _run_locked(self, *, full_scan: bool, run_id: int | None) -> SyncResult:
        await self.account_health.record_checking()
        cookies = await self.auth.load_cookies()
        source = None
        try:
            authenticated = await asyncio.wait_for(
                self._check_authenticated(cookies), timeout=self.prepare_timeout_seconds
            )
        except TimeoutError:
            logger.error(
                "Browser did not answer the login check within %ss; relaunching it",
                self.prepare_timeout_seconds,
            )
            log_asyncio_tasks()
            if run_id is None:
                # Scheduled runs create their row later; record this one so the
                # activity page shows the failure instead of a silent gap.
                run_id = await SyncService(_ExpiredProvider(), self.archive, self.jobs).create_run(
                    full_scan=full_scan
                )
            return await self._abandon_timed_out_run(run_id, BROWSER_STUCK_CODE)
        if authenticated:
            source = self.source_factory()
            provider = DouyinProvider(source, known_ids=set())
            if not full_scan:
                for row in await self.database.fetchall(
                    "SELECT s.kind, s.remote_id, si.item_id FROM library_sources s "
                    "JOIN source_items si ON si.source_id=s.id"
                ):
                    provider.source_ids.setdefault((row["kind"], row["remote_id"]), set()).add(row["item_id"])
        else:
            await self.database.execute(
                "UPDATE auth_sessions SET status='expired' WHERE provider='douyin'"
            )
            provider = _ExpiredProvider()
        try:
            started = time.monotonic()
            result = await SyncService(provider, self.archive, self.jobs).run(
                full_scan=full_scan, run_id=run_id
            )
            metrics.info("run=%d full=%s status=%s discovered=%d queued=%d error=%s elapsed_ms=%d",
                         result.run_id, full_scan, result.status, result.discovered, result.enqueued,
                         result.error_code, (time.monotonic() - started) * 1000)
            if result.status == "paused":
                return result
            if result.error_code == SessionExpired.code:
                await self.database.execute(
                    "UPDATE auth_sessions SET status='expired' WHERE provider='douyin'"
                )
            checked_at = int(time.time())
            if result.error_code is not None:
                await self.account_health.record_failure(
                    result.error_code, checked_at=checked_at
                )
            else:
                await self.account_health.record_success(
                    await self.account_health.infer_self_profile(),
                    verified_at=checked_at,
                    sync_completed_at=checked_at,
                )
            return result
        finally:
            if source is not None:
                await source.close()

    async def wait_for_idle(self) -> None:
        while self._tasks:
            await asyncio.gather(*tuple(self._tasks))

    async def close(self) -> None:
        tasks = tuple(self._tasks)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


class ArchiveRuntime:
    """Own the NAS scheduler, discovery browser and durable download workers."""

    def __init__(
        self,
        settings: Settings,
        database: Database,
        auth_service: AuthService,
        browser_coordinator: BrowserCoordinator,
    ) -> None:
        self.settings = settings
        self.database = database
        self.auth_service = auth_service
        self.browser_coordinator = browser_coordinator
        self.archive = ArchiveRepository(database)
        self.jobs = JobRepository(database)
        self.sync = RuntimeSyncCoordinator(
            database,
            self.archive,
            self.jobs,
            auth_service,
            browser_coordinator,
            run_timeout_seconds=settings.sync_run_timeout_seconds,
        )
        self.http = httpx.AsyncClient(
            follow_redirects=True,
            timeout=httpx.Timeout(60, connect=20),
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/136.0 Safari/537.36"
                ),
                "Referer": "https://www.douyin.com/",
            },
        )
        self.store = ObjectStore(settings.archive_root)
        self.telemetry = TelemetrySampler(database, settings.archive_root)
        self.media_probe = MediaProbe()
        self.media_probe_backfill = MediaProbeBackfill(
            database, settings.archive_root, self.media_probe
        )
        self.sidecars = SidecarWriter(database, settings.archive_root)
        self.review = CollectionReview(database)
        self._review_task: asyncio.Task[Any] | None = None
        handler = ArchiveJobHandler(
            database,
            MediaDownloader(self.store, self.http),
            CollectionProjector(settings.archive_root),
            archive_root=settings.archive_root,
            media_probe=self.media_probe,
            sidecars=self.sidecars,
        )
        worker_prefix = f"{socket.gethostname()}-{os.getpid()}"
        self._make_worker = lambda index: Worker(
            self.jobs, handler, worker_id=f"{worker_prefix}-{index}"
        )
        self.workers: list[Worker] = []
        self._worker_tasks: list[asyncio.Task[None]] = []
        self.settings_store = SettingsStore(
            database,
            defaults=RuntimeSettings.from_env(settings),
        )
        self.runtime_settings = self.settings_store.defaults
        self.remote_sampler = RemoteCheckSampler(
            database, self.sync.check_item_availability, per_day=self.runtime_settings.remote_check_per_day
        )
        self.media_url_refresher = MediaUrlRefresher(database, self.sync.fetch_item_records)
        self.notification_watcher = NotificationWatcher(
            database,
            settings.archive_root,
            notifier=Notifier({}),
            interval_seconds=settings.sync_interval_seconds,
            coordinator=browser_coordinator,
        )
        self.poster_cache = PosterCache(settings.archive_root, concurrency=6)
        self.poster_warmer = PosterWarmer(database, self.poster_cache, settings.archive_root)
        self.creator_checker = CreatorStatusChecker(
            database, self.sync.probe_creator_profile, rescue=self.sync.trigger_creator_archive
        )
        self.creator_media = CreatorMediaPreserver(database, settings.archive_root)
        self.creator_catalog = CreatorCatalogScanner(database, self.sync.scan_creator_catalog)
        self.item_covers = ItemCoverPreserver(database, settings.archive_root)
        self.verifier = ArchiveVerifier(database, settings.archive_root)
        self.database_backups = DatabaseBackups(
            settings.archive_root / "data" / "archive.sqlite3",
            settings.archive_root / "data" / "backups",
        )
        self._creator_backfill_task: asyncio.Task[int] | None = None
        self._probe_task: asyncio.Task[None] | None = None
        self._scheduler: Any = None
        self._log_handler = None

    async def start(self) -> None:
        from apscheduler.schedulers.asyncio import AsyncIOScheduler

        self._log_handler = open_sync_log(self.settings.archive_root)
        await recover_interrupted_sync_runs(self.database)
        await self.jobs.recover_stale_running(older_than_seconds=0)
        await DownloadProgressRepository(self.database).backfill_parts(self.store)
        await start_browser_without_blocking_app(self.browser_coordinator)
        self.auth_service.on_authenticated = self._initial_sync
        self.runtime_settings = await self.settings_store.load()
        self._apply_window(self.runtime_settings)
        self._refresh_watcher(self.runtime_settings)
        resize_workers(self.workers, self._worker_tasks, self._make_worker, self.runtime_settings.download_workers)
        self._probe_task = asyncio.create_task(self._probe_existing_media())
        self._creator_backfill_task = asyncio.create_task(
            backfill_snapshots(self.database, self.settings.archive_root)
        )
        self._scheduler = AsyncIOScheduler(timezone="Asia/Shanghai")
        configure_scheduler(
            self._scheduler,
            self.sync,
            self.settings,
            telemetry=self.telemetry,
            sync_interval_seconds=self.runtime_settings.sync_interval_seconds,
        )
        self._scheduler.add_job(
            daytime_job(self.settings, self.notification_watcher.check, "notification-watch"),
            "interval",
            seconds=60,
            id="notification-watch",
            max_instances=1,
            coalesce=True,
            replace_existing=True,
        )
        self._scheduler.add_job(
            daytime_job(self.settings, self.remote_sampler.run_batch, "remote-check-sampler"),
            "interval",
            seconds=RUN_EVERY_SECONDS,
            id="remote-check-sampler",
            max_instances=1,
            coalesce=True,
            replace_existing=True,
        )
        self._scheduler.add_job(
            daytime_job(self.settings, self.media_url_refresher.run_batch, "media-url-refresh"),
            "interval",
            seconds=MEDIA_REFRESH_EVERY_SECONDS,
            id="media-url-refresh",
            max_instances=1,
            coalesce=True,
            replace_existing=True,
        )
        for job, seconds, job_id in (
            (self.creator_checker.run_tick, CREATOR_CHECK_EVERY_SECONDS, "creator-status-check"),
            (self.creator_media.run_batch, CREATOR_MEDIA_EVERY_SECONDS, "creator-media-preserve"),
            (self.creator_catalog.run_tick, CREATOR_CATALOG_EVERY_SECONDS, "creator-catalog-scan"),
            (self.item_covers.run_batch, ITEM_COVER_EVERY_SECONDS, "item-cover-preserve"),
            (self.verifier.run_batch, INTEGRITY_EVERY_SECONDS, "archive-integrity-check"),
            (self.database_backups.run_tick, DB_BACKUP_EVERY_SECONDS, "database-backup"),
            (self.sidecars.run_batch, SIDECAR_EVERY_SECONDS, "media-server-sidecars"),
            (self.review.run_tick, REVIEW_EVERY_SECONDS, "collection-review"),
        ):
            if job_id in {
                "creator-status-check", "creator-media-preserve",
                "creator-catalog-scan", "item-cover-preserve",
            }:
                job = daytime_job(self.settings, job, job_id)
            self._scheduler.add_job(
                job,
                "interval",
                seconds=seconds,
                id=job_id,
                max_instances=1,
                coalesce=True,
                replace_existing=True,
            )
        self._scheduler.add_job(
            daytime_job(self.settings, self.poster_warmer.run_batch, "poster-warmup"),
            "interval",
            seconds=WARM_EVERY_SECONDS,
            id="poster-warmup",
            max_instances=1,
            coalesce=True,
            replace_existing=True,
        )
        self._scheduler.start()
        if not in_quiet_hours(self.settings) and await self.auth_service.load_cookies():
            await daytime_job(self.settings, self._startup_sync, "startup-sync")()

    async def _startup_sync(self) -> None:
        previous = await self.database.fetchone("SELECT mode, status FROM sync_runs ORDER BY id DESC LIMIT 1")
        await self.sync.trigger_sync(full_scan=bool(previous and previous["mode"] == "full" and previous["status"] == "paused"))

    async def stop(self) -> None:
        self.auth_service.on_authenticated = None
        if self._scheduler is not None:
            self._scheduler.shutdown(wait=False)
            self._scheduler = None
        for task in self._worker_tasks:
            task.cancel()
        for task in self._worker_tasks:
            with suppress(asyncio.CancelledError):
                await task
        self._worker_tasks.clear()
        if self._creator_backfill_task is not None:
            self._creator_backfill_task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await self._creator_backfill_task
            self._creator_backfill_task = None
        if self._probe_task is not None:
            self._probe_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._probe_task
            self._probe_task = None
        close_sync_log(self._log_handler)
        await self.sync.close()
        await self.http.aclose()

    def build_review_soon(self) -> None:
        """The review page was opened before any snapshot exists."""
        if self._review_task is None or self._review_task.done():
            self._review_task = asyncio.create_task(self.review.rebuild())

    async def apply_settings(self, values: RuntimeSettings) -> None:
        """Make UI changes effective now: reschedule syncs and resize the pool."""
        previous = self.runtime_settings
        self.runtime_settings = values
        if self._scheduler is not None and values.sync_interval_seconds != previous.sync_interval_seconds:
            reschedule_sync(self._scheduler, values.sync_interval_seconds)
        if (values.quiet_hours_enabled, values.quiet_hours_start, values.quiet_hours_end) != (
            previous.quiet_hours_enabled, previous.quiet_hours_start, previous.quiet_hours_end
        ):
            self._apply_window(values)
        self._refresh_watcher(values)
        resize_workers(self.workers, self._worker_tasks, self._make_worker, values.download_workers)

    def _apply_window(self, values: RuntimeSettings) -> None:
        # All scheduled wrappers reference this same Settings instance.
        self.settings.quiet_hours_enabled = values.quiet_hours_enabled
        self.settings.quiet_hours_start = values.quiet_hours_start
        self.settings.quiet_hours_end = values.quiet_hours_end
        if self._scheduler is not None:
            self._scheduler.reschedule_job(
                "daily-deep-sync", trigger="cron", **daytime_cron(self.settings, 3, 20)
            )
            self._scheduler.reschedule_job(
                "weekly-full-sync", trigger="cron", day_of_week="sun",
                **daytime_cron(self.settings, 4, 10)
            )

    def _refresh_watcher(self, values: RuntimeSettings) -> None:
        self.notification_watcher.notifier = Notifier(values.notifications)
        self.notification_watcher.interval_seconds = values.sync_interval_seconds
        self.remote_sampler.per_day = values.remote_check_per_day

    async def trigger_sync(self, *, full_scan: bool) -> int:
        return await self.sync.trigger_sync(full_scan=full_scan)

    async def trigger_creator_archive(
        self, creator_id: str, *, full_scan: bool = True, rule: CreatorSubscription | None = None
    ) -> ArchiveBatch:
        return await self.sync.trigger_creator_archive(creator_id, full_scan=full_scan, rule=rule)

    async def check_item_availability(self, remote_id: str) -> str:
        return await self.sync.check_item_availability(remote_id)

    async def refresh_creator_profile(self, creator_id: str) -> CreatorRecord:
        return await self.sync.refresh_creator_profile(creator_id)

    async def check_creator_status(self, creator_id: str) -> str | None:
        return await self.creator_checker.check(creator_id)

    def dashboard_runtime(self) -> dict[str, object]:
        return {
            "workerCount": len(self.workers),
            "activeWorkers": sum(not task.done() for task in self._worker_tasks),
            "browser": self.browser_coordinator.runtime_state(),
        }

    async def _probe_existing_media(self) -> None:
        while await self.media_probe_backfill.run_batch(limit=25):
            await asyncio.sleep(0.25)

    async def _initial_sync(self) -> int:
        return await self.trigger_sync(full_scan=True)
