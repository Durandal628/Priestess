CREATE TABLE IF NOT EXISTS events (
    event_id   TEXT PRIMARY KEY,
    source     TEXT NOT NULL,
    kind       TEXT NOT NULL,
    time       REAL NOT NULL,
    confidence REAL NOT NULL,
    visibility TEXT NOT NULL,
    simulated  INTEGER NOT NULL,
    payload    TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS episodes (
    id         TEXT PRIMARY KEY,
    started_at REAL NOT NULL,
    ended_at   REAL NOT NULL,
    summary    TEXT NOT NULL,
    visibility TEXT NOT NULL,
    evidence   TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS beliefs (
    id         TEXT PRIMARY KEY,
    subject    TEXT NOT NULL,
    statement  TEXT NOT NULL,
    confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    retracted  INTEGER NOT NULL,
    visibility TEXT NOT NULL,
    evidence   TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS relationship_observations (
    id          TEXT PRIMARY KEY,
    person      TEXT NOT NULL,
    observation TEXT NOT NULL,
    observed_at REAL NOT NULL,
    visibility  TEXT NOT NULL,
    evidence    TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS tendencies (
    id          TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    strength    REAL NOT NULL CHECK (strength BETWEEN 0 AND 1),
    visibility  TEXT NOT NULL,
    evidence    TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS commitments (
    id         TEXT PRIMARY KEY,
    person     TEXT NOT NULL,
    promise    TEXT NOT NULL,
    due_at     REAL,
    status     TEXT NOT NULL CHECK (status IN ('open', 'kept', 'broken', 'withdrawn')),
    visibility TEXT NOT NULL,
    evidence   TEXT NOT NULL
) STRICT;

-- One row per commit and scope. A scope is a table name; its current version is the highest one.
CREATE TABLE IF NOT EXISTS state_versions (
    scope        TEXT NOT NULL,
    version      INTEGER NOT NULL,
    committed_at REAL NOT NULL,
    reason       TEXT NOT NULL,
    PRIMARY KEY (scope, version)
) STRICT;

-- Trigram, because Chinese has no spaces between words.
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5 (
    text, scope UNINDEXED, record_id UNINDEXED, visibility UNINDEXED, tokenize = 'trigram'
);
