-- Atomic runtime locks and fixed-window counters (replaces Redis SETNX/INCR on edge runtimes)
CREATE TABLE IF NOT EXISTS runtime_locks (key TEXT PRIMARY KEY, expires_at DATETIME NOT NULL);
CREATE TABLE IF NOT EXISTS runtime_counters (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at DATETIME NOT NULL);
