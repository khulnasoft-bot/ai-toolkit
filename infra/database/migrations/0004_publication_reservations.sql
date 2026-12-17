-- Durable replay protection for publications: one reservation row per
-- (kind, ref_id) where kind is 'manifest' or 'approval'. The primary key
-- makes reserve* atomic across publisher processes; `completed` marks a
-- finished publication whose reservations become permanent.
create table if not exists publication_reservations (
  publication_id text not null,
  kind text not null check (kind in ('manifest', 'approval')),
  ref_id text not null,
  completed boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (kind, ref_id)
);
create index if not exists publication_reservations_pub_idx
  on publication_reservations(publication_id);
