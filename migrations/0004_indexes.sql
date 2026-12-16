-- ORB-ENG-004 §6.3: indexes for wallet history, event-by-round lookups and
-- ordered slot scans (previously sequential scans; EXPLAIN captured in
-- docs/verification/explain-0004.txt).
create index if not exists entries_wallet_round on entries (wallet, round_pubkey);
create index if not exists chain_events_round on chain_events ((data->>'roundId'), slot, signature, event_index);
create index if not exists chain_events_slot on chain_events (cluster, slot, signature, event_index);
create index if not exists rounds_round_id_desc on rounds (round_id desc);
create index if not exists tx_attempts_round on tx_attempts (round_pubkey, action) where round_pubkey is not null;
create index if not exists jobs_round on jobs (round_pubkey, state);
