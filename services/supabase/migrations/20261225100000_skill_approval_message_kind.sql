-- Skill approval session cards.
-- docs/specs/2026-12-24-skill-approval-phase1-design.md §8–§9
--
-- No BEGIN/COMMIT: the Hangzhou psql runner wraps each file in its own
-- transaction and executes the file with plpgsql EXECUTE, which rejects
-- transaction commands.

alter table amux.messages drop constraint if exists messages_kind_check;
alter table amux.messages add constraint messages_kind_check
  check (kind = any (array['text', 'system', 'idea_event', 'agent_reply', 'app_action', 'skill_approval']));
