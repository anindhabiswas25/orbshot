-- Raw account bytes of each finished round (round, rules, entries), stored
-- by the cleanup sweep before it closes any account. The API rebuilds the
-- same public views from them once the accounts are gone (web finding 1).
create table round_archive (
  cluster     text not null,
  program_id  text not null,
  round_id    u64 not null,
  archive     jsonb not null,
  slot        u64 not null,
  created_at  timestamptz not null default now(),
  primary key (cluster, program_id, round_id)
);
