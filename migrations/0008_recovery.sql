-- Rules v3 (private mainnet beta) §6: an explicit RECOVERY arena phase for
-- stalled, expired or uncertain rounds. Recovery never moves money by
-- itself: it surfaces the permissionless on-chain step that is overdue
-- (cancel_timeout, record_ore_outcome, checkpoint, claim) while the keeper,
-- the rescue keeper or the RPC-only CLI performs it.

alter table arena_state drop constraint arena_state_phase_check;
alter table arena_state add constraint arena_state_phase_check
  check (phase in ('waiting','signing','preparing','live','settling','awaiting_ore','recovery','results','paused'));
