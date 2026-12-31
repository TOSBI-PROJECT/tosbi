CREATE TABLE keeper_watch (
  id          INTEGER PRIMARY KEY,            -- protection id
  done        INTEGER NOT NULL,
  t_expire    INTEGER NOT NULL,
  perpdex     TEXT NOT NULL,
  position_id TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  checked_at  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX keeper_watch_due ON keeper_watch (done, t_expire);

CREATE TABLE settled_events (
  protection_id TEXT PRIMARY KEY,
  early         INTEGER NOT NULL,
  degraded      INTEGER NOT NULL,
  tx_hash       TEXT NOT NULL
);

CREATE TABLE state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
