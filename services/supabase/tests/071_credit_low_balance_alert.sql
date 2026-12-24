-- Low-balance admin alert columns and recipient lookup (#2656).
begin;

select plan(8);

select has_column('amux', 'team_credit_balance', 'low_balance_alerted',
  'wallet records whether the current low-balance episode was already alerted');
select has_column('amux', 'team_credit_balance', 'low_balance_alert_pending',
  'wallet records whether FC still needs to deliver the admin alert');
select has_column('amux', 'team_credit_balance', 'low_balance_alert_claimed_at',
  'wallet records the FC delivery lease');
select has_index('amux', 'team_credit_balance', 'team_credit_balance_low_alert_pending_idx',
  'pending low-balance alerts can be claimed without a full scan');
select has_function('amux', 'team_owner_admin_user_ids', array['uuid'],
  'FC can list owner/admin user ids for a team');

select ok(
  not has_function_privilege('authenticated', 'amux.team_owner_admin_user_ids(uuid)', 'execute'),
  'authenticated cannot enumerate team admins through the alert helper'
);
select ok(
  has_function_privilege('service_role', 'amux.team_owner_admin_user_ids(uuid)', 'execute'),
  'service_role can list team owner/admin user ids'
);
select ok(
  not has_table_privilege('authenticated', 'amux.team_credit_balance', 'SELECT'),
  'authenticated still cannot read wallet rows, including the new alert flags'
);

select * from finish();
rollback;
