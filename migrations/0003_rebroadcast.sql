-- Signed bytes of each attempt, so a pending transaction can be re-broadcast
-- verbatim (same signature: it can land at most once) while its blockhash is
-- valid, instead of waiting for expiry when the network drops it
-- (ORB-ENG-002 §9). Signed transactions carry no secrets; worker ER
-- transactions carry no private shot data.
alter table tx_attempts add column if not exists raw_tx bytea;
alter table tx_attempts add column if not exists broadcasts integer not null default 1;
