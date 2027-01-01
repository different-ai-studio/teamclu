-- Partner Capability Packs Phase B1 (#2933):
-- Add declarative Dynamic UI templates (`ui_templates`) to partner capability
-- packs so partners can publish, project, and atomically roll back json-render
-- UI templates alongside Skills and CLI connectors.
--
-- Design: docs/specs/2027-01-01-partner-capability-packs-design.md (§4.8)
-- Idempotent migration safe for fresh bootstrap and live environments.

alter table amux.partner_capability_packs
  add column if not exists ui_templates jsonb not null default '[]'::jsonb;

do $$
begin
  if not exists (
    select 1
      from pg_constraint
     where conname = 'partner_capability_packs_ui_templates_is_array'
       and conrelid = 'amux.partner_capability_packs'::regclass
  ) then
    alter table amux.partner_capability_packs
      add constraint partner_capability_packs_ui_templates_is_array
      check (jsonb_typeof(ui_templates) = 'array');
  end if;
end $$;
