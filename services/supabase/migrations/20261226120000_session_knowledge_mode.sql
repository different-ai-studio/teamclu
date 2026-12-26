-- Whether agents in a session may look things up in the team library.
-- `auto`: they decide. `off`: only when a message asks for it (@知识库).
-- Additive with a default, so a daemon or client that does not know the column
-- behaves as before.

alter table amux.sessions
  add column if not exists knowledge_mode text not null default 'auto';

alter table amux.sessions
  drop constraint if exists sessions_knowledge_mode_check;
alter table amux.sessions
  add constraint sessions_knowledge_mode_check check (knowledge_mode in ('auto', 'off'));

comment on column amux.sessions.knowledge_mode is
  'auto: agents may search the team library. off: only on a turn whose message asks for it.';
