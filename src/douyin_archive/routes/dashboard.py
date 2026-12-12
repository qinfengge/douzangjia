from __future__ import annotations

import os
import time

from fastapi import APIRouter, Query, Request
from fastapi.responses import StreamingResponse

from ..dashboard_events import dashboard_event_stream
from ..dashboard_service import DashboardService
from ..telemetry import process_memory_bytes as _proc_memory_bytes
from ..telemetry import system_memory as _system_memory
from .home import library_counts_for_state

router = APIRouter(prefix="/api")


def _system_snapshot() -> dict[str, object]:
    cpu_count = os.cpu_count() or 1
    try:
        load_1, load_5, load_15 = os.getloadavg()
    except (OSError, AttributeError):
        load_1 = load_5 = load_15 = 0.0
    memory_total, memory_used = _system_memory()
    return {
        "cpuCount": cpu_count,
        "cpuLoadPercent": round(min(max(load_1 / cpu_count * 100, 0), 100), 1),
        "loadAverage1m": round(load_1, 2),
        "loadAverage5m": round(load_5, 2),
        "loadAverage15m": round(load_15, 2),
        "memoryTotalBytes": memory_total,
        "memoryUsedBytes": memory_used,
        "processMemoryBytes": _proc_memory_bytes(),
    }


@router.get("/dashboard")
async def dashboard(request: Request) -> dict[str, object]:
    runtime_owner = getattr(request.app.state, "runtime", None)
    runtime = runtime_owner.dashboard_runtime() if runtime_owner is not None else None
    return await DashboardService(
        request.app.state.database,
        request.app.state.settings.archive_root,
        started_at=int(getattr(request.app.state, "started_at", time.time())),
    ).snapshot(runtime=runtime, library_totals=await library_counts_for_state(request.app.state))


@router.get("/dashboard/series")
async def dashboard_series(
    request: Request,
    window: str = Query(default="24h", pattern="^(15m|24h|7d)$"),
) -> dict[str, object]:
    service = DashboardService(
        request.app.state.database,
        request.app.state.settings.archive_root,
        started_at=int(getattr(request.app.state, "started_at", time.time())),
    )
    return {"window": window, "items": await service.series(window)}


@router.get("/events")
async def dashboard_events(request: Request) -> StreamingResponse:
    service = DashboardService(
        request.app.state.database,
        request.app.state.settings.archive_root,
        started_at=int(getattr(request.app.state, "started_at", time.time())),
    )

    async def load_snapshot() -> dict[str, object]:
        runtime_owner = getattr(request.app.state, "runtime", None)
        runtime = (
            runtime_owner.dashboard_runtime() if runtime_owner is not None else None
        )
        return await service.snapshot(
            runtime=runtime,
            library_totals=await library_counts_for_state(request.app.state),
        )

    return StreamingResponse(
        dashboard_event_stream(
            load_snapshot, request.app.state.dashboard_events, refresh_seconds=1.0
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
        },
    )
