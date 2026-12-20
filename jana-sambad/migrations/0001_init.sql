-- The Worker also creates this table automatically on first request.
CREATE TABLE IF NOT EXISTS records (
  coll    TEXT    NOT NULL,   -- fb, help, donors, volunteers, articles, committees, members, tasks, settings
  id      TEXT    NOT NULL,
  data    TEXT    NOT NULL,   -- JSON document
  updated INTEGER NOT NULL,   -- ms timestamp, drives live sync
  PRIMARY KEY (coll, id)
);
CREATE INDEX IF NOT EXISTS records_updated ON records (updated);
