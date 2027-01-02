-- pgTAP tests for Partner Capability Packs Phase B1 declarative UI templates (#2933).
begin;
select plan(6);

-- 1. Column exists on amux.partner_capability_packs with jsonb type
select has_column(
  'amux',
  'partner_capability_packs',
  'ui_templates',
  'partner_capability_packs has ui_templates jsonb column'
);

select col_type_is(
  'amux',
  'partner_capability_packs',
  'ui_templates',
  'jsonb',
  'partner_capability_packs.ui_templates is jsonb'
);

-- 2. Defaults to empty JSON array
insert into amux.partner_capability_packs (provider, slug, display_name)
values ('betly', 'betly-ui-default-test', 'Betly UI Default Test');

select is(
  (select ui_templates from amux.partner_capability_packs where provider = 'betly' and slug = 'betly-ui-default-test'),
  '[]'::jsonb,
  'ui_templates defaults to empty jsonb array'
);

-- 3. Accepts valid array of declarative UI templates
update amux.partner_capability_packs
   set ui_templates = jsonb_build_array(
         jsonb_build_object(
           'slug', 'betly/store-daily-kpi',
           'name', '门店日报 KPI',
           'description', '每日核心经营指标卡片',
           'inputSchema', '{}'::jsonb,
           'specTemplate', jsonb_build_object(
             'root', 'main',
             'elements', jsonb_build_object(
               'main', jsonb_build_object('type', 'Card', 'props', jsonb_build_object('title', '门店日报'))
             )
           ),
           'boundSkillOrApi', 'dynamic-query'
         )
       )
 where provider = 'betly'
   and slug = 'betly-ui-default-test';

select is(
  (select jsonb_array_length(ui_templates) from amux.partner_capability_packs where provider = 'betly' and slug = 'betly-ui-default-test'),
  1,
  'partner_capability_packs accepts valid jsonb array for ui_templates'
);

-- 4. Rejects non-array jsonb payload (object)
select throws_ok(
  $$update amux.partner_capability_packs
       set ui_templates = '{}'::jsonb
     where provider = 'betly'
       and slug = 'betly-ui-default-test'$$,
  '23514',
  null,
  'ui_templates check constraint rejects non-array jsonb object'
);

-- 5. Rejects non-array jsonb payload (string)
select throws_ok(
  $$update amux.partner_capability_packs
       set ui_templates = '"invalid"'::jsonb
     where provider = 'betly'
       and slug = 'betly-ui-default-test'$$,
  '23514',
  null,
  'ui_templates check constraint rejects non-array jsonb scalar'
);

select * from finish();
rollback;
