CREATE TABLE keeper_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  INTEGER NOT NULL,   
  finished_at INTEGER NOT NULL,
  cursor      INTEGER NOT NULL,   
  next_id     INTEGER NOT NULL,   
  settled     INTEGER NOT NULL,
  failed      INTEGER NOT NULL,
  skipped     INTEGER NOT NULL
);

CREATE TABLE keeper_calls (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  run_started_at   INTEGER NOT NULL,         
  protection_id    INTEGER NOT NULL,
  method           TEXT NOT NULL CHECK (method IN ('settle', 'settle_early')),
  outcome          TEXT NOT NULL CHECK (outcome IN ('settled', 'failed', 'skipped')),
  tx_hash          TEXT,                      
  error            TEXT,                      
  t_expire         INTEGER NOT NULL,
  ledger           INTEGER,
  ledger_closed_at INTEGER,                  
  latency_s        INTEGER,                   
  payout           TEXT                       
);

CREATE INDEX keeper_calls_protection ON keeper_calls (protection_id);