-- ORB-ENG-004 §6.1 / §6.3 / §9: cross-replica idempotency, fenced leased
-- jobs, a transactional outbox, event cursors, proof references, audit and
-- recovery status. Reuses jobs / tx_attempts / index_cursors / audit_log.

create table idempotency_records (
  wallet       text not null,           -- or 'ip:<addr>' for unauthenticated calls
  operation    text not null,
  key          text not null check (length(key) between 1 and 200),
  request_hash text not null,
  status       integer not null,
  response     jsonb not null,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  primary key (wallet, operation, key)
);
create index idempotency_records_expiry on idempotency_records (expires_at);

-- Fixed-window throttles shared by every API replica.
create table rate_limits (
  bucket       text primary key,
  window_start timestamptz not null,
  hits         integer not null
);

-- Jobs are fenced by the arena leader epoch that created/leased them.
alter table jobs add column if not exists epoch bigint;
alter table jobs add column if not exists priority smallint not null default 5;
alter table jobs add column if not exists dead_letter boolean not null default false;
alter table tx_attempts add column if not exists cluster text;
alter table tx_attempts add column if not exists program_id text;
alter table tx_attempts add column if not exists action_key text;
create index if not exists tx_attempts_action_key on tx_attempts (action_key) where action_key is not null;

-- Durable per-topic sequence for client events (§7.2): written in the same
-- transaction as the state change, delivered by the stream hub.
create table outbox (
  id            bigserial primary key,
  topic         text not null,
  seq           bigint not null,
  event_id      uuid not null unique,
  schema_version integer not null default 2,
  round_id      u64,
  stage         text,
  commitment    text not null default 'confirmed' check (commitment in ('provisional','confirmed','finalized')),
  source_slot   u64,
  signature     text,
  private_to    text,                    -- wallet for owner-only topics
  payload       jsonb not null,
  created_at    timestamptz not null default now(),
  delivered_at  timestamptz,
  unique (topic, seq)
);
create index outbox_undelivered on outbox (id) where delivered_at is null;

create table outbox_topics (
  topic text primary key,
  seq   bigint not null
);

create table proof_refs (
  cluster      text not null,
  program_id   text not null,
  round_id     u64 not null,
  kind         text not null,           -- snapshot_open, snapshot_close, pair_vrf, map_vrf, ore_outcome, result
  sha256       text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  uri          text,
  signature    text,
  slot         u64,
  replicated   boolean not null default false,
  created_at   timestamptz not null default now(),
  primary key (cluster, program_id, round_id, kind)
);

create table audit_events (
  id        bigserial primary key,
  actor     text not null,
  action    text not null,
  target    text,
  epoch     bigint,
  detail    jsonb not null default '{}',
  at        timestamptz not null default now()
);

create table recovery_status (
  cluster      text not null,
  program_id   text not null,
  round_id     u64 not null,
  step         text not null,            -- planner action kind
  seat         smallint not null default -1,
  attempts     integer not null default 0,
  last_error   text,
  error_class  text,
  last_block_height u64,
  next_retry_at timestamptz not null default now(),
  outstanding  boolean not null default true,
  updated_at   timestamptz not null default now(),
  primary key (cluster, program_id, round_id, step, seat)
);
create index recovery_status_due on recovery_status (next_retry_at) where outstanding;
