from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from .config import Settings

logger = logging.getLogger(__name__)
SYNC_TIMEZONE = ZoneInfo("Asia/Shanghai")


def in_quiet_hours(settings: Settings, now: datetime | None = None) -> bool:
    """Evaluate the local half-open window, including windows across midnight."""
    if not settings.quiet_hours_enabled:
        return False
    if now is None:
        now = datetime.now(SYNC_TIMEZONE)
    elif now.tzinfo is not None:
        now = now.astimezone(SYNC_TIMEZONE)
    current = now.strftime("%H:%M")
    start, end = settings.quiet_hours_start, settings.quiet_hours_end
    if start == end:
        return False
    if start < end:
        return start <= current < end
    return current >= start or current < end


# Only scheduler-owned tasks (including their child tasks) inherit this guard.
_automatic: ContextVar[Settings | None] = ContextVar("automatic_sync", default=None)


class QuietPause(Exception):
    """End discovery at a page boundary without reconciling a partial list."""


def check_window() -> None:
    settings = _automatic.get()
    if settings and in_quiet_hours(settings):
        raise QuietPause


def daytime_job(
    settings: Settings, job: Callable[[], Awaitable[Any]], job_id: str
) -> Callable[[], Awaitable[Any]]:
    async def run() -> Any:
        if in_quiet_hours(settings):
            logger.debug("Quiet hours: skipping %s", job_id)
            return None
        token = _automatic.set(settings)
        try:
            return await job()
        except QuietPause:
            logger.info("Quiet hours: pausing %s", job_id)
        finally:
            _automatic.reset(token)

    return run


def daytime_cron(settings: Settings, hour: int, minute: int) -> dict[str, int]:
    """Move a fixed nightly job to the end of the quiet window if needed."""
    scheduled = datetime(2026, 1, 1, hour, minute, tzinfo=SYNC_TIMEZONE)
    if in_quiet_hours(settings, scheduled):
        hour, minute = map(int, settings.quiet_hours_end.split(":"))
    return {"hour": hour, "minute": minute}


def configure_scheduler(
    scheduler: Any,
    sync_service: Any,
    settings: Settings,
    *,
    telemetry: Any | None = None,
    sync_interval_seconds: int | None = None,
) -> None:
    interval = sync_interval_seconds or settings.sync_interval_seconds
    scheduler.add_job(
        daytime_job(settings, sync_service.run_incremental, "incremental-sync"),
        "interval",
        seconds=interval,
        id="incremental-sync",
        max_instances=1,
        coalesce=True,
        replace_existing=True,
    )
    scheduler.add_job(
        daytime_job(settings, sync_service.run_creator_subscriptions, "creator-subscriptions"),
        "interval",
        seconds=min(interval, 300),
        id="creator-subscriptions",
        max_instances=1,
        coalesce=True,
        replace_existing=True,
    )
    scheduler.add_job(
        daytime_job(
            settings, sync_service.run_creator_identity_backfill, "creator-identity-backfill"
        ),
        "interval",
        seconds=120,
        id="creator-identity-backfill",
        max_instances=1,
        coalesce=True,
        replace_existing=True,
    )
    scheduler.add_job(
        daytime_job(settings, sync_service.run_incremental, "daily-deep-sync"),
        "cron",
        **daytime_cron(settings, 3, 20),
        id="daily-deep-sync",
        max_instances=1,
        coalesce=True,
        replace_existing=True,
    )
    scheduler.add_job(
        daytime_job(settings, sync_service.run_full, "weekly-full-sync"),
        "cron",
        day_of_week="sun",
        **daytime_cron(settings, 4, 10),
        id="weekly-full-sync",
        max_instances=1,
        coalesce=True,
        replace_existing=True,
    )
    if telemetry is not None:
        scheduler.add_job(
            telemetry.sample,
            "interval",
            seconds=5,
            id="telemetry-sample",
            max_instances=1,
            coalesce=True,
            replace_existing=True,
        )
        scheduler.add_job(
            telemetry.prune,
            "cron",
            hour=2,
            minute=40,
            id="telemetry-prune",
            max_instances=1,
            coalesce=True,
            replace_existing=True,
        )


SYNC_JOB_IDS = ("incremental-sync", "creator-subscriptions")


def reschedule_sync(scheduler: Any, seconds: int) -> None:
    for job_id in SYNC_JOB_IDS:
        scheduler.reschedule_job(
            job_id,
            trigger="interval",
            seconds=min(seconds, 300) if job_id == "creator-subscriptions" else seconds,
        )
