"""Bounded discovery diagnostics. Never log page contents, cookies or media URLs."""

import logging
from logging.handlers import RotatingFileHandler
from pathlib import Path

metrics = logging.getLogger("douyin_archive.sync_metrics")


def open_sync_log(root: Path) -> RotatingFileHandler | None:
    try:
        directory = root / "logs"
        directory.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(
            directory / "sync.log", maxBytes=2 * 1024 * 1024, backupCount=3, encoding="utf-8"
        )
    except OSError:
        logging.getLogger(__name__).warning("Cannot open sync metrics log")
        return None
    handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
    metrics.setLevel(logging.INFO)
    metrics.addHandler(handler)
    return handler


def close_sync_log(handler: RotatingFileHandler | None) -> None:
    if handler:
        metrics.removeHandler(handler)
        handler.close()
