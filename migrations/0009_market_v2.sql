-- ORB-LAB-001 §A.1, §A.5, §B: V2 live market path and the seat window.
--
-- market_latest_v2: latest public tick per (cluster, program, round) — the
-- REST snapshot behind GET /v2/rounds/:id/market and the reconnect fallback.
-- Ticks are NOT written to the durable outbox (money and lifecycle only);
-- live ticks go out via NOTIFY orb_market_v2 (never the v1 channel).
create table market_latest_v2 (
  cluster     text not null,
  program_id  text not null,
  round_id    numeric(20,0) not null,
  epoch       text not null,
  sequence    numeric(20,0) not null,
  tick        jsonb not null,
  updated_at  timestamptz not null default now(),
  primary key (cluster, program_id, round_id)
);

-- Gateway readiness, written every second by the V2 market gateway. The
-- scheduler issues paid offers only while a fresh row says ready.
create table market_gateway_status (
  cluster     text not null,
  program_id  text not null,
  gateway_id  text not null,
  ready       boolean not null,
  reasons     jsonb not null default '[]',
  detail      jsonb not null default '{}',
  updated_at  timestamptz not null default now(),
  primary key (cluster, program_id)
);

-- Provisional baseline != the opening accepted on chain (or any other
-- market-integrity failure). An open incident stops new admissions.
create table market_incidents (
  id          bigserial primary key,
  cluster     text not null,
  program_id  text not null,
  round_id    numeric(20,0),
  kind        text not null,
  detail      jsonb not null default '{}',
  opened_at   timestamptz not null default now(),
  resolved_at timestamptz
);
create index market_incidents_open on market_incidents (cluster, program_id) where resolved_at is null;

-- Seat window (§A.5): offers are created 'pending' before create_round and
-- become 'offered' only once the round is confirmed on chain, with
-- expires_at = the round's on-chain offer_deadline (never a local guess).
alter table offers drop constraint offers_state_check;
alter table offers add constraint offers_state_check
  check (state in ('pending','offered','quoted','signed','confirmed','expired','declined'));
drop index offers_active_seat;
drop index offers_active_wallet;
create unique index offers_active_seat on offers (cluster, program_id, round_id, seat) where state in ('pending','offered','quoted','signed','confirmed');
create unique index offers_active_wallet on offers (cluster, program_id, round_id, wallet) where state in ('pending','offered','quoted','signed','confirmed');
