-- oa:non-additive
-- oa:verify Drops retired bus_send_keys table and its unique index (unreferenced since v0.645.4 / #5787) on empty and populated upgrades while preserving users, bus_machines, all other tables, foreign keys, and database integrity (#5795).
DROP TABLE IF EXISTS bus_send_keys;
