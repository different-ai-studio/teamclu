grant execute on function amux.scoped_app_agent_enable(uuid,uuid,uuid,uuid,text),
  amux.scoped_app_agent_disable(uuid,uuid),
  amux.scoped_post_app_action(uuid,uuid,uuid,text,text,jsonb,text,text,text,integer),
  amux.scoped_ack_app_action(uuid,uuid,uuid,text,text,jsonb),
  amux.scoped_app_agent_set_server_actions(uuid,uuid,boolean),
  amux.scoped_post_app_server_action(uuid,uuid,text,jsonb,text,text,text),
  amux.scoped_get_app_server_action(uuid,uuid,uuid),
  amux.scoped_get_app_action_for_visitor(uuid,uuid,uuid,uuid) to teamclu_platform_function_owner;
