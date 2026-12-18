-- The commitment the archive was read at. The sweep archives from a
-- finalized read in production; the API reports exactly this value.
alter table round_archive add column commitment text not null default 'confirmed' check (commitment in ('confirmed','finalized'));
