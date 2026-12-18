-- ORB-QA-003 §2 keeper reliability.
--
-- 1. Finalized component receipts. A component row is first projected at
--    `confirmed` and promoted to `finalized` only after the same effect is
--    read back from a finalized snapshot. Each row carries the action key and
--    signature that paid it, the confirmed and finalized slots and, for ORE,
--    the raw token units.
-- 2. Fork rollback. A resolved row stays immutable once finalized. A row
--    resolved only at `confirmed` may be rolled back when finalized state
--    disagrees (a dropped fork). That needs an explicit session flag, and the
--    trigger writes an audit row for it.
-- 3. A durable cleanup queue for completed and cancelled rounds. It replaces
--    the in-memory "closed" set, so a restart right after publication loses
--    nothing.

alter table settlement_components add column if not exists action_key text;
alter table settlement_components add column if not exists confirmed_slot u64;
alter table settlement_components add column if not exists finalized_slot u64;
alter table settlement_components add column if not exists finalized_at timestamptz;

create table settlement_rollbacks (
  id          bigserial primary key,
  cluster     text not null,
  program_id  text not null,
  round_id    u64 not null,
  wallet      text not null,
  component   text not null,
  old_row     jsonb not null,
  new_row     jsonb not null,
  detected_at timestamptz not null default now()
);

create or replace function settlement_component_guard() returns trigger language plpgsql as $$
begin
  if old.resolved and (new.amount_paid <> old.amount_paid or new.signature is distinct from old.signature or not new.resolved) then
    if coalesce(old.commitment, 'confirmed') = 'confirmed' and current_setting('orbshot.fork_rollback', true) = 'on' then
      insert into settlement_rollbacks (cluster, program_id, round_id, wallet, component, old_row, new_row)
      values (old.cluster, old.program_id, old.round_id, old.wallet, old.component, to_jsonb(old), to_jsonb(new));
      return new;
    end if;
    raise exception 'resolved settlement component is immutable';
  end if;
  if old.commitment = 'finalized' and new.commitment is distinct from 'finalized' then
    raise exception 'finalized settlement component cannot regress';
  end if;
  return new;
end $$;

create table round_cleanup (
  cluster         text not null,
  program_id      text not null,
  round_id        u64 not null,
  reason          text not null,
  state           text not null default 'pending' check (state in ('pending','done','blocked')),
  attempts        integer not null default 0,
  last_error      text,
  next_attempt_at timestamptz not null default now(),
  enqueued_at     timestamptz not null default now(),
  done_at         timestamptz,
  detail          jsonb not null default '{}',
  primary key (cluster, program_id, round_id)
);
create index round_cleanup_due on round_cleanup (cluster, program_id, next_attempt_at) where state = 'pending';

-- Rounds that finished before this migration go into the queue as well.
-- A round whose account is already gone is marked done on its first pass.
insert into round_cleanup (cluster, program_id, round_id, reason)
select cluster, program_id, round_id, 'backfill:' || state from arena_rounds where state in ('completed','cancelled')
on conflict do nothing;
