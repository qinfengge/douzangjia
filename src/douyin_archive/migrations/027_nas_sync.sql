-- Keep creator discovery separate from likes, favorites and the public catalog.
CREATE TABLE IF NOT EXISTS creator_works (
    item_id TEXT PRIMARY KEY REFERENCES items(remote_id),
    creator_id TEXT NOT NULL REFERENCES creators(remote_id),
    metadata_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS creator_works_creator ON creator_works(creator_id, item_id);

CREATE TABLE IF NOT EXISTS creator_rules (
    creator_id TEXT PRIMARY KEY REFERENCES creator_subscriptions(creator_id) ON DELETE CASCADE,
    media_type TEXT NOT NULL DEFAULT 'all' CHECK(media_type IN ('all','video','gallery')),
    since INTEGER,
    max_items INTEGER CHECK(max_items > 0),
    priority INTEGER NOT NULL DEFAULT 100
);

CREATE TABLE IF NOT EXISTS local_removals (
    item_id TEXT PRIMARY KEY REFERENCES items(remote_id),
    removed_at INTEGER NOT NULL,
    prior_status TEXT,
    purged_at INTEGER
);
CREATE INDEX IF NOT EXISTS local_removals_time ON local_removals(removed_at DESC, item_id);
