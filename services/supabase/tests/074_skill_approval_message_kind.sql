-- 074_skill_approval_message_kind.sql
--
-- messages.kind accepts skill_approval so the cloud can post approval cards.
-- docs/specs/2026-12-24-skill-approval-phase1-design.md §8–§9
--
-- Run via:
--   cd services/supabase/tests && ./run.sh 074_skill_approval_message_kind.sql

begin;

select plan(1);

select ok(
  pg_get_constraintdef(oid) like '%skill_approval%',
  'messages_kind_check includes skill_approval'
)
from pg_constraint
where conname = 'messages_kind_check';

select * from finish();
rollback;
