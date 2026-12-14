-- Orbshot read model and worker coordination (PRD §11.2).
-- The chain is authoritative for every financial fact: these tables are a
-- projection plus job bookkeeping, never transaction authorization.
-- u64 lamports and scores are numeric(20,0); integer unix seconds are kept
-- separately from operational timestamptz columns.

create table rule_versions (
  version        integer primary key,
  rules_pda      text not null,
  hash           text not null unique,
  manifest       jsonb not null,
  finalized_slot bigint
);

create table assets (
  rules_version  integer not null references rule_versions (version),
  asset_id       integer not null,
  provider_id    integer not null,
  feed_account   text,
  exponent       smallint not null,
  step_ppb       numeric(20,0) not null,
  certification  jsonb not null default '{}',
  primary key (rules_version, asset_id)
);

-- Latest projection at `confirmed`; finalized_* track the irreversible view.
create table rounds (
  round_pubkey     text primary key,
  round_id         numeric(20,0) not null unique,
  phase            text not null check (phase in ('open','preparing','scheduled','settling','finalized','cancelled')),
  cancel_reason    integer,
  rules_version    integer not null,
  rules_hash       text not null,
  entry_lamports   numeric(20,0) not null,
  min_players      smallint not null,
  max_players      smallint not null,
  entry_count      smallint not null,
  asset_x          integer,
  asset_y          integer,
  lobby_deadline   bigint not null,
  prep_deadline    bigint,
  t0               bigint,
  t_lock           bigint,
  t_end            bigint,
  settle_deadline  bigint,
  ready            boolean not null,
  x                bigint,
  y                bigint,
  best_score       numeric(20,0),
  valid_bitmap     bigint not null,
  winner_bitmap    bigint not null,
  vault            text not null,
  vault_closed     boolean not null default false,
  gross            numeric(20,0) not null,
  claimed          numeric(20,0) not null,
  refund_liability numeric(20,0) not null,
  prize_liability  numeric(20,0) not null,
  last_slot        bigint not null,
  commitment       text not null check (commitment in ('confirmed','finalized')),
  finalized_phase  text,
  finalized_slot   bigint,
  updated_at       timestamptz not null default now()
);
create index rounds_open_work on rounds (phase) where not vault_closed;

create table entries (
  round_pubkey     text not null references rounds (round_pubkey),
  wallet           text not null,
  seat             smallint not null,
  deposit          numeric(20,0) not null,
  -- Public only after reveal; never the private PER revision or cells.
  revealed_cells   smallint[],
  score            numeric(20,0),
  entitlement      numeric(20,0),
  claimed          boolean not null default false,
  claimed_lamports numeric(20,0) not null default 0,
  claim_sig        text,
  last_slot        bigint not null,
  commitment       text not null check (commitment in ('confirmed','finalized')),
  primary key (round_pubkey, wallet),
  unique (round_pubkey, seat)
);

create table snapshots (
  round_pubkey   text not null,
  kind           text not null check (kind in ('open','close')),
  timestamp_us   numeric(20,0) not null,
  payload_hash   text not null,
  artifact_uri   text,
  feed_ids       integer[] not null,
  prices         numeric(20,0)[] not null,
  exponents      smallint[] not null,
  confidences    numeric(20,0)[] not null,
  updated_us     numeric(20,0)[] not null,
  signer         text not null,
  verify_sig     text,
  primary key (round_pubkey, kind)
);

create table chain_events (
  cluster     text not null,
  signature   text not null,
  event_index integer not null,
  slot        bigint not null,
  block_time  bigint,
  type        text not null,
  data        jsonb not null,
  commitment  text not null check (commitment in ('confirmed','finalized')),
  primary key (cluster, signature, event_index)
);
create index chain_events_provisional on chain_events (slot) where commitment = 'confirmed';

create table jobs (
  id          bigserial primary key,
  round_pubkey text not null,
  action      text not null,
  seat_key    text not null,
  payload     jsonb not null default '{}',
  state       text not null check (state in ('pending','running','sent','done','cancelled')),
  attempts    integer not null default 0,
  run_after   timestamptz not null default now(),
  lease_until timestamptz,
  lease_owner text,
  last_error  text,
  tx_sig      text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (round_pubkey, action, seat_key)
);
create index jobs_due on jobs (run_after) where state in ('pending','running','sent');

create table tx_attempts (
  signature         text primary key,
  job_id            bigint references jobs (id),
  round_pubkey      text,
  action            text not null,
  layer             text not null check (layer in ('base','er')),
  blockhash         text not null,
  last_valid_height bigint not null,
  status            text not null check (status in ('sent','confirmed','failed','expired')),
  error_code        text,
  slot              bigint,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index tx_attempts_job on tx_attempts (job_id);

create table index_cursors (
  source              text primary key,
  last_signature      text,
  last_slot           bigint,
  last_finalized_slot bigint,
  updated_at          timestamptz not null default now()
);

create table auth_challenges (
  nonce_hash  text primary key,
  wallet      text not null,
  domain      text not null,
  expires_at  timestamptz not null,
  consumed_at timestamptz
);

create table audit_log (
  id        bigserial primary key,
  actor     text not null,
  action    text not null,
  target    text,
  result    text not null,
  at        timestamptz not null default now()
);

-- Operational flags (e.g. soft pause of new rounds). Not an on-chain pause.
create table system_state (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

create table alerts (
  id          bigserial primary key,
  kind        text not null,
  severity    text not null check (severity in ('info','warning','critical')),
  round_pubkey text,
  message     text not null,
  data        jsonb not null default '{}',
  created_at  timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index alerts_open_once on alerts (kind, coalesce(round_pubkey, '')) where resolved_at is null;
