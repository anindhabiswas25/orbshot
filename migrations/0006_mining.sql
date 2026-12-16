-- ORB-ENG-004 §4 / §6.3: ORE binding, per-entry mining positions and the
-- §4.4 settlement components. Projections of chain state: every amount is
-- copied from an account or event, never computed here.

create table ore_bindings (
  cluster         text not null,
  program_id      text not null,
  official_round  u64 not null,
  round_id        u64 not null,
  ore_program_hash text not null,
  board_end_slot  u64,
  bound_slot      u64 not null,
  winning_square  smallint check (winning_square between 0 and 24),
  outcome_slot    u64,
  outcome_sig     text,
  primary key (cluster, program_id, official_round),
  unique (cluster, program_id, round_id)
);

create table mining_positions (
  cluster         text not null,
  program_id      text not null,
  round_id        u64 not null,
  wallet          text not null,
  seat            smallint not null check (seat between 0 and 19),
  official_round  u64 not null,
  extras          smallint not null check (extras between 1 and 3),
  cap             u64 not null,
  unit            u64 not null,
  cells           smallint not null check (cells between 3 and 5),
  state           text not null check (state in ('reserved','deployed','skipped','checkpointed','settled')),
  requested_mask  integer,
  executed_mask   integer,
  deployed        u64 not null default 0,
  setup_spent     u64 not null default 0,
  released        u64 not null default 0,
  skip_reason     text,
  checkpoint_deadline_slot u64,
  deploy_sig      text,
  checkpoint_sig  text,
  updated_slot    u64 not null,
  primary key (cluster, program_id, round_id, wallet),
  foreign key (cluster, program_id, official_round) references ore_bindings (cluster, program_id, official_round),
  check (unit * cells <= cap),
  check (deployed <= cap)
);
-- A wallet's ORE authority supports one open position at a time.
create unique index mining_positions_active_wallet on mining_positions (cluster, program_id, wallet)
  where state in ('reserved','deployed');

-- One row per (round, wallet, component): the completion barrier input.
create table settlement_components (
  cluster      text not null,
  program_id   text not null,
  round_id     u64 not null,
  wallet       text not null,
  component    text not null check (component in ('market','mining_release','mining_sol','ore','rent')),
  amount_due   u64,
  amount_paid  u64 not null default 0,
  raw_units    u64,                -- ORE grams for the ore component
  reason       text,
  evidence_slot u64,
  signature    text,
  commitment   text check (commitment in ('confirmed','finalized')),
  resolved     boolean not null default false,
  updated_at   timestamptz not null default now(),
  primary key (cluster, program_id, round_id, wallet, component),
  check (amount_due is null or amount_paid <= amount_due or component = 'ore')
);
create index settlement_components_open on settlement_components (cluster, program_id, round_id) where not resolved;

-- Paid rows are immutable except to advance commitment to finalized.
create or replace function settlement_component_guard() returns trigger language plpgsql as $$
begin
  if old.resolved and (new.amount_paid <> old.amount_paid or new.signature is distinct from old.signature or not new.resolved) then
    raise exception 'resolved settlement component is immutable';
  end if;
  return new;
end $$;
create trigger settlement_components_guard before update on settlement_components for each row execute function settlement_component_guard();

-- One public result per binding, versioned completion snapshot.
create table round_results (
  cluster        text not null,
  program_id     text not null,
  round_id       u64 not null,
  kind           text not null check (kind in ('normal','cancelled')),
  official_round u64,
  winning_square smallint,
  winners        integer not null,
  market_paid    u64 not null,
  mining_sol_paid u64 not null,
  ore_paid       u64 not null,
  snapshot       jsonb not null,
  snapshot_version integer not null default 1,
  signature      text not null,
  slot           u64 not null,
  commitment     text not null check (commitment in ('confirmed','finalized')),
  finalized_at   timestamptz,
  primary key (cluster, program_id, round_id)
);
