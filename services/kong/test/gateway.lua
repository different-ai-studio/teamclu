-- Run from services/kong with Lua or OpenResty. No network or app bodies.
local null, answer, sent, upstream, response, calls, route, err = {}, nil
package.loaded["cjson.safe"] = { null = null, encode = function(t) sent=t; return "metadata" end,
  decode = function(s) assert(s=="decision"); return answer end }
package.loaded["resty.http"] = {new=function()
  return {
    set_timeouts=function(_,c,_,r) assert(c==300 and r==2000) end,
    connect=function(_,opts)
      calls=calls+1
      assert(opts.host=="app-gateway-auth.teamclu-dev.svc.cluster.local" and opts.port==9001)
      assert(opts.scheme=="http" and not opts.ssl_verify and not opts.ssl_server_name)
      assert(not opts.ssl_client_cert and not opts.ssl_client_priv_key)
      if err=="connect" then return nil,"failed" end
      return true
    end,
    request=function(_,req)
      assert(req.method=="POST" and req.path=="/internal/app-gateway/authorize" and req.body=="metadata")
      assert(not req.headers.Authorization and not req.headers.Cookie)
      if err=="timeout" then return nil,"timeout" end
      return {status=err or 200,headers={["Content-Type"]="application/json",["Cache-Control"]="no-store"},
        body_reader=(function() local data="decision"; return function() local d=data; data=nil; return d end end)()}
    end,
    close=function() end, set_keepalive=function() return true end,
  }
end}
package.loaded["kong.db.schema.typedefs"] = {
  host=function(opts) return opts end, protocols_http={}, no_consumer={},
}
local schema=dofile("plugins/teamclu-app-gateway/schema.lua")
assert(schema.name=="teamclu-app-gateway")
local defaults={}
for _,field in ipairs(schema.fields[3].config.fields) do
  for k,v in pairs(field) do defaults[k]=v.default end
end
assert(defaults.direct==false and defaults.all_apps==false)
local plugin=dofile("plugins/teamclu-app-gateway/handler.lua")
local host="fin.example.org"
local conf={ namespace="teamclu-dev",region="cn-hangzhou",login_host="login.apps.dev.teamclu.cn",
  direct_hosts={host},reserved_hosts={"api.dev.teamclu.cn"},connect_timeout=300,read_timeout=2000,direct=true }
local id="11111111-2222-4333-8444-555555555555"
local origin="finance.cn-hangzhou-vpc.fcapp.run"
local function reset(path,h)
  path=path or "/report?a=1&a=2"
  sent, response, calls, route, err=nil, {}, 0, "apps-fallback", nil
  answer={decision="allow",appId=id,environmentId=null,originHost=origin,identity=null,
    originAuthorization="Bearer abc.def.ghi",renewalCookie=null}
  upstream={host=h or host,cookie="a=1; __teamclu_app_session=session; b=2",
    ["x-teamclu-user-id"]="fake",["x-webauth-user"]="fake",["x-teamclu-embed-token"]="embed",
    ["x-teamclu-cron-entry"]="fake",["x-teamclu-origin-authorization"]="fake",
    ["x-teamclu-apps-only"]="fake",["x-forwarded-host"]="fake",authorization="business",origin="https://"..host}
  local function set(k,v) upstream[k:lower()]=v end
  ngx={var={request_uri=path,upstream_uri=path:match("^[^?]+"),args=path:match("%?(.*)"),request_id="req"},
    req={get_headers=function() local t={};for k,v in pairs(upstream) do t[k]=v end;return t end},
    now=function() return 1 end,header=response}
  kong={ctx={plugin={}},router={get_route=function() return {name=route,hosts=route~="apps-fallback" and {host} or nil} end},
    request={get_path=function() return ngx.var.upstream_uri end,get_method=function() return "POST" end,get_host=function() return h or host end},
    service={set_target=function(t,p) assert(p==443);upstream.target=t end,
      set_tls_verify=function(on) upstream.verify=on;return true end,set_retries=function(n) upstream.retries=n end,
      request={set_scheme=function(s) upstream.scheme=s end,clear_header=set,set_header=set}},
    response={exit=function(status,_,headers) response.status=status;response.headers=headers;return status end}}
end
local n=0
local function run(status,count)
  plugin:access(conf)
  assert(response.status==status,"expected "..tostring(status)..", got "..tostring(response.status))
  assert(calls==count and (not status or not upstream.target))
  n=n+1
end
reset(); run(nil,1)
assert(sent.host==host and sent.appSession=="session" and sent.embedToken=="embed")
assert(sent.requestTarget=="/report?a=1&a=2" and not sent.authorization and not sent.cookie)
assert(upstream.verify and upstream.scheme=="https" and upstream.target==origin and upstream.host==origin)
assert(upstream.retries==0 and upstream.authorization=="business" and upstream.cookie=="a=1; b=2")
assert(ngx.var.upstream_x_forwarded_host==host and ngx.var.upstream_x_forwarded_proto=="https")
assert(upstream["sec-fetch-site"]=="same-origin" and upstream["x-teamclu-origin-authorization"]=="Bearer abc.def.ghi")
for _,k in ipairs({"x-teamclu-user-id","x-webauth-user","x-teamclu-embed-token","x-teamclu-cron-entry","x-teamclu-apps-only"}) do assert(not upstream[k],k) end
reset()
answer.identity={userId=id,email="a@example.org",orgId=id}
local renewal="__teamclu_app_session=abc; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300"
answer.renewalCookie=renewal
run(nil,1)
assert(upstream["x-teamclu-user-id"]==id and upstream["x-teamclu-user-email"]=="a@example.org")
response["Set-Cookie"]={"a=1","__teamclu_app_session=fake","b=2"}
response["Content-Disposition"]=" attachment "
response["X-Teamclu-Origin-Authorization"]="secret"
plugin:header_filter(conf)
assert(not response["Content-Disposition"] and not response["X-Teamclu-Origin-Authorization"])
assert(table.concat(response["Set-Cookie"],"|")=="a=1|b=2|"..renewal)
reset();run(nil,1);response["Content-Disposition"]="attachment; filename=file";plugin:header_filter(conf)
assert(response["Content-Disposition"]=="attachment; filename=file")
for _,p in ipairs({"/internal","/v1/internal/a","/v1/auth/signup","/__teamclu/other"}) do reset(p);run(404,0) end
for _,p in ipairs({"/a/../b","//a","/%2f","/a;b","/a\\b"}) do reset(p);run(400,0) end
for _,p in ipairs({"/__teamclu/auth/callback?code=one","/__teamclu/auth/logout","/__teamclu/action/a","/__teamclu/sdk.js"}) do
  reset(p);run(nil,0);assert(upstream["x-teamclu-apps-only"]=="1" and not upstream.target)
end
reset("/",conf.login_host);run(nil,0)
reset("/","api.dev.teamclu.cn");run(404,0)
reset("/","unknown.example.org");run(404,0)
reset();route="user-apps";conf.direct=false;run(nil,0);assert(upstream["x-teamclu-apps-only"]=="1")
reset();run(404,0);conf.direct=true
reset();upstream.cookie={"__teamclu_app_session=x","__teamclu_app_session=y"};run(400,0)
reset();ngx.var.upstream_uri="/changed";run(400,0)
for _,e in ipairs({"connect","timeout",302,401,500}) do reset();err=e;run(503,1) end
for _,h in ipairs({"localhost","a.b.cn-hangzhou-vpc.fcapp.run","x.cn-beijing-vpc.fcapp.run",origin..":443",origin..".example.org","127.0.0.1"}) do reset();answer.originHost=h;run(503,1) end
for _,patch in ipairs({{extra=true},{identity={userId="bad\r\nheader"}},{renewalCookie="a=1"},{originAuthorization=""},{decision="unknown"}}) do
  reset();for k,v in pairs(patch) do answer[k]=v end;run(503,1)
end
reset();answer.environmentId=nil;run(503,1)
for _,status in ipairs({400,403,404,503}) do reset();answer={decision="respond",status=status};run(status,1) end
reset();answer={decision="respond",status=302,location="https://"..conf.login_host.."/?app=x&r=y"};run(302,1)
assert(response.headers.Location==answer.location)
reset();answer={decision="respond",status=302,location="https://"..conf.login_host..".evil.org/"};run(503,1)
reset("/","unknown.example.org");conf.all_apps=true;answer={decision="respond",status=404};run(404,1)
reset("/","api.dev.teamclu.cn");run(404,0);conf.all_apps=false
reset(); upstream.connection="keep-alive, X-Custom";upstream["x-custom"]="drop";run(nil,1)
assert(not upstream["x-custom"])
reset(); upstream["x-teamclu-embed-token"]={"a","b"};run(400,0)
reset(); ngx.req.get_headers=function() return {}, "truncated" end;run(400,0)
reset();kong.service.set_tls_verify=function() return nil,"failed" end;run(503,1)
reset();run(nil,1);response["X-Teamclu-Internal-Denial"]="private";plugin:header_filter(conf)
assert(not response["X-Teamclu-Internal-Denial"])
reset();answer.identity={userId=id,extra=true};run(503,1)
reset();answer.renewalCookie=renewal.."; Domain=.example.org";run(503,1)
reset();answer={decision="respond",status=302,location="https://"..conf.login_host.."/?app=ok\r\nInjected: yes"};run(503,1)
reset();answer={decision="respond",status=403,extra=true};run(503,1)
reset();upstream.host={host,host};run(400,0)
reset();upstream.host="FIN.EXAMPLE.ORG.:443";run(nil,1);assert(sent.host==host)
reset();ngx.var.args="changed";run(400,0)
reset();answer.originHost="-a.cn-hangzhou-vpc.fcapp.run";run(503,1)
reset();answer.originHost="a.cn-hangzhou-vpc.fcapp.run/";run(503,1)
reset();upstream.cookie="__teamclu_sso=private";run(nil,1);assert(not upstream.cookie)
reset();answer.identity={userId=id,email=false};run(503,1)
conf.direct=false
reset("/reports/%E8%B4%A2%E5%8A%A1.pdf");route="user-apps";run(nil,0)
assert(upstream["x-teamclu-apps-only"]=="1" and not upstream.target)
reset("/%69nternal/app-gateway/authorize");route="user-apps";ngx.var.upstream_uri="/internal/app-gateway/authorize";run(404,0)
conf.direct=true
reset("/reports/%E8%B4%A2%E5%8A%A1.pdf");run(400,0)
print(n.." gateway scenarios passed")
