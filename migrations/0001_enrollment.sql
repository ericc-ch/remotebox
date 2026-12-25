CREATE TABLE nodes (
  name TEXT PRIMARY KEY,
  tunnel_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE enrollments (
  device_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  node TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approving', 'approved')),
  tunnel_id TEXT,
  expires_at INTEGER NOT NULL
);
