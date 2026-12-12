-- #3998 Slice 2: write-only stream keys (PATs), additive. A stream key is a
-- tokens row whose stream_name is set; it can only connect as the producer of
-- that one stream. scope stays inside the 0076 CHECK ('full', 'read') and is
-- stored as 'read', so a server that does not know stream_name still treats the
-- row as a restricted key (fail closed). NULL for every existing token.
ALTER TABLE `tokens` ADD `stream_name` text;
