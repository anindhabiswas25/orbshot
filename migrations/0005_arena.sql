-- ORB-ENG-004 §2.2 / §6.3: one global arena, a fund-free queue and seat
-- offers. The chain stays authoritative for funded seats: an offer is only a
-- signed admission grant, and a confirmed on-chain entry wins over any row.
-- u64 values are numeric(20,0) bounded to [0, 2^64-1].

create domain u64 as numeric(20,0) check (value >= 0 and value <= 18446744073709551615);

-- One row per (cluster, program, arena). `epoch` is the fencing token: a
-- leader must present it on every scheduling write, and acquiring an expired
-- lease increments it so a paused former leader can no longer write.
create table arena_state (
  cluster          text not null,
  program_id       text not null,
  arena            smallint not null default 0,
  epoch            bigint not null default 0,
  leader           text,
  lease_until      timestamptz,
  phase            text not null default 'waiting'
                   check (phase in ('waiting','signing','preparing','live','settling','awaiting_ore','results','paused')),
  active_round_id  u64,
  next_round_id    u64 not null default 1,
  last_result_round_id u64,
  replay_round_id  u64,              -- previous round whose participants may express replay
  blocking_reason  text,
  updated_at       timestamptz not null default now(),
  primary key (cluster, program_id, arena)
);

-- Monotonic queue order across restores.
create sequence queue_seq;

create table queue_tickets (
  id                 bigserial primary key,
  cluster            text not null,
  program_id         text not null,
  arena              smallint not null default 0,
  wallet             text not null,
  seq                bigint not null default nextval('queue_seq'),
  state              text not null check (state in ('waiting','offered','admitted','left','expired')),
  presence_until     timestamptz not null,
  extras_preference  smallint not null default 0 check (extras_preference between 0 and 3),
  replay             boolean not null default false,  -- joined via replay interest
  consecutive_rounds integer not null default 0,
  last_admitted_at   timestamptz,
  admitted_round_id  u64,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
-- One active ticket per wallet per cluster/program/arena.
create unique index queue_tickets_active_wallet on queue_tickets (cluster, program_id, arena, wallet)
  where state in ('waiting','offered');
create index queue_tickets_order on queue_tickets (cluster, program_id, arena, seq) where state = 'waiting';

-- Round-level admission record (an orbshot round id is reserved before
-- create_round lands so offers can be bound to it).
create table arena_rounds (
  cluster          text not null,
  program_id       text not null,
  round_id         u64 not null,
  official_round   u64 not null,
  rules_hash       text not null,
  epoch            bigint not null,
  offer_deadline   timestamptz not null,
  deploy_before_slot u64 not null,
  state            text not null default 'signing' check (state in ('signing','sealed','cancelled','completed')),
  created_at       timestamptz not null default now(),
  primary key (cluster, program_id, round_id)
);
-- One OfficialRoundBinding per ORE round (mirrors the program's high-water mark).
create unique index arena_rounds_official on arena_rounds (cluster, program_id, official_round);

create table offers (
  id            uuid primary key,
  cluster       text not null,
  program_id    text not null,
  round_id      u64 not null,
  ticket_id     bigint not null references queue_tickets (id),
  wallet        text not null,
  seat          smallint not null check (seat between 0 and 19),
  grant_nonce   u64 not null,
  state         text not null check (state in ('offered','quoted','signed','confirmed','expired','declined')),
  expires_at    timestamptz not null,
  epoch         bigint not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  foreign key (cluster, program_id, round_id) references arena_rounds (cluster, program_id, round_id)
);
-- Never two concurrent grants for one seat, nor two live offers per wallet.
create unique index offers_active_seat on offers (cluster, program_id, round_id, seat) where state in ('offered','quoted','signed','confirmed');
create unique index offers_active_wallet on offers (cluster, program_id, round_id, wallet) where state in ('offered','quoted','signed','confirmed');
create unique index offers_nonce on offers (cluster, program_id, grant_nonce);

-- Quote digests: immutable once issued (a quote never reserves money).
create table quotes (
  quote_hash    text primary key check (quote_hash ~ '^[0-9a-f]{64}$'),
  offer_id      uuid not null references offers (id),
  wallet        text not null,
  extras        smallint not null check (extras between 0 and 3),
  max_debit     u64 not null,
  grant_max_debit u64 not null check (grant_max_debit <= max_debit),
  body          jsonb not null,
  grant_bytes   bytea,
  grant_sig     bytea,
  expires_at    timestamptz not null,
  created_at    timestamptz not null default now()
);
create index quotes_offer on quotes (offer_id);

create or replace function forbid_update() returns trigger language plpgsql as $$
begin
  raise exception '% rows are immutable', tg_table_name;
end $$;
create trigger quotes_immutable before update on quotes for each row execute function forbid_update();
