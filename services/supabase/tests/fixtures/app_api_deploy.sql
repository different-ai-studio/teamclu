select amux.app_api_enroll_role(:'env',:'a',:'admin',:'teams','caller','a','synthetic ciphertext')->>'appId';
\set attempt '00000000-0000-0010-0000-000000000302'
insert into amux.app_delegations(delegate_user_id,principal_user_id) values
 ('00000000-0000-0010-0000-000000000202','00000000-0000-0010-0000-000000000201');
\i fixtures/app_api_deploy_commands.sql
