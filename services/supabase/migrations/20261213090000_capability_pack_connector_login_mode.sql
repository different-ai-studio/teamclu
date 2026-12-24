-- 能力包 CLI 连接器的登录方式（#2262 第二期）。
--
-- 第一期只认一种登录：login_args 末尾是 --output-qrcode 的扫码登录。别的 CLI
-- 要么弹浏览器 OAuth，要么打印网址和验证码，要么干脆靠环境变量里的 API Token，
-- 客户端需要知道该给用户看什么。login_mode 把这件事写进目录：
--
--   none         没有登录
--   qrcode       CLI 把二维码写成 PNG（login_args 末尾是 --output-qrcode）
--   browser      CLI 在本机打开浏览器授权
--   device_code  CLI 打印网址和验证码，用户去网页输入
--   token        不交互登录，凭证在环境变量里；login_args 必须为空
--
-- 和 login_args 的一致性由 FC 校验（validation/capability-pack.ts）和 daemon
-- 再校验一次；这里只约束取值，并按旧数据的 argv 回填：没有 login_args 但有
-- login_check_args 的记为 token，末尾是 --output-qrcode 的记为 qrcode，其余有
-- login_args 的记为 browser。
--
-- Idempotent：self-host 的 apply-migrations 会重复执行。

alter table amux.team_capability_pack_connectors
  add column if not exists login_mode text not null default 'none';

update amux.team_capability_pack_connectors
set login_mode = case
  when jsonb_array_length(login_args) = 0 then 'token'
  when login_args ->> (jsonb_array_length(login_args) - 1) = '--output-qrcode' then 'qrcode'
  else 'browser'
end
where login_mode = 'none'
  and (jsonb_array_length(login_args) > 0 or jsonb_array_length(login_check_args) > 0);

alter table amux.team_capability_pack_connectors
  drop constraint if exists team_capability_pack_connectors_login_mode;
alter table amux.team_capability_pack_connectors
  add constraint team_capability_pack_connectors_login_mode
    check (login_mode in ('none', 'qrcode', 'browser', 'device_code', 'token'));
