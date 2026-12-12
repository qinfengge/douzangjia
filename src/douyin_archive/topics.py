from __future__ import annotations

import re
from typing import Any

# A hashtag may immediately follow Chinese text, another tag or a line break.
_URL = re.compile(r"https?://[^\s]+", re.IGNORECASE)
_TOPIC = re.compile(r"[#＃]([\w]+(?:-[\w]+)*)")


def caption_topics(description: str) -> list[str]:
    return list(dict.fromkeys(_TOPIC.findall(_URL.sub("", description or ""))))


def extract_topics(record: dict[str, Any], description: str) -> tuple[str, ...]:
    topics: dict[str, None] = {}
    for field, key in (("text_extra", "hashtag_name"), ("cha_list", "cha_name")):
        entries = record.get(field)
        if not isinstance(entries, list):
            continue
        for entry in entries:
            name = entry.get(key) if isinstance(entry, dict) else None
            if isinstance(name, str) and (tag := name.strip().lstrip("#＃").strip()):
                topics[tag] = None
    return tuple(topics or caption_topics(description))
