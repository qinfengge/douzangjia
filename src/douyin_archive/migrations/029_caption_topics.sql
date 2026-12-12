-- Fill missing topics without touching manual tags or replacing structured topics.
-- The existing items_fts_au trigger also refreshes the search index.
UPDATE items
SET metadata_json=json_set(metadata_json, '$.hashtags', json(caption_topics(description)))
WHERE (instr(description, '#') OR instr(description, '＃'))
  AND json_valid(metadata_json)
  AND COALESCE(json_array_length(metadata_json, '$.hashtags'), 0)=0
  AND caption_topics(description)<>'[]';
