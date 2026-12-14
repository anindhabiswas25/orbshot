-- Step 7: API, auth and market gateway.

-- Round fields the proof bundle and history need.
alter table rounds
  add column if not exists randomness   text,      -- hex, once the pair is selected
  add column if not exists created_at_s bigint,
  add column if not exists sealed_at_s  bigint;

-- SIWS: verify the exact bytes issued.
alter table auth_challenges
  add column if not exists message   text,
  add column if not exists issued_at timestamptz not null default now();
create index if not exists auth_challenges_expiry on auth_challenges (expires_at);

-- Logged-out API tokens until they expire.
create table if not exists auth_revocations (
  jti        text primary key,
  expires_at timestamptz not null
);

-- Latest public market tick per round (market-gateway writes, API reads).
-- Live fan-out goes over NOTIFY orb_market; this row serves REST and resync.
create table if not exists market_latest (
  round_pubkey text primary key,
  epoch        text not null,
  seq          bigint not null,
  tick         jsonb not null,
  updated_at   timestamptz not null default now()
);
