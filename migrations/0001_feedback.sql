CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  heard TEXT,     -- the words Hams wrote that the tester marked
  correct TEXT,   -- what it should have been
  note TEXT,
  context TEXT,   -- a few words either side of the marked words
  dialect TEXT,
  source TEXT,    -- mic or file
  tester TEXT,    -- optional name the tester typed
  version TEXT
);
