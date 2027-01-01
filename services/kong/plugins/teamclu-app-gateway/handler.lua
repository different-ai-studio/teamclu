local http = require "resty.http"
local json = require "cjson.safe"
local ssl = require "ngx.ssl"
local null = json.null
local plugin = { VERSION = "0.1.0", PRIORITY = 950 }
local cert, key
local session = "__teamclu_app_session"

-- Only the authorization cosocket uses this client identity. Rotate by rollout.
local function pem(file, parse)
  local f = io.open("/etc/apps-gateway/" .. file, "rb")
  if not f then return end
  local data = f:read("*a")
  f:close()
  return parse(data)
end

function plugin:init_worker()
  cert = pem("tls.crt", ssl.parse_pem_cert)
  key = pem("tls.key", ssl.parse_pem_priv_key)
end

local function authorize(conf, input)
  if not cert or not key then return end
  local body = json.encode(input)
  if not body or #body > 32768 then return end
  local host = "app-gateway-auth." .. conf.namespace .. ".svc.cluster.local"
  local client = http.new()
  client:set_timeouts(conf.connect_timeout, conf.read_timeout, conf.read_timeout)
  local ok = client:connect({
    scheme = "https", host = host, port = 9443, ssl_verify = true,
    ssl_server_name = host, ssl_client_cert = cert, ssl_client_priv_key = key,
  })
  if not ok then return end
  local res = client:request({
    method = "POST", path = "/internal/app-gateway/authorize", body = body,
    headers = { Host = host, ["Content-Type"] = "application/json" },
  })
  if not res or res.status ~= 200 or res.headers["Content-Type"] ~= "application/json"
      or res.headers["Cache-Control"] ~= "no-store" then
    client:close()
    return
  end
  local chunks, size = {}, 0
  while true do
    local chunk, err = res.body_reader(8192)
    if err then client:close(); return end
    if not chunk then break end
    size = size + #chunk
    if size > 32768 then client:close(); return end
    chunks[#chunks+1] = chunk
  end
  client:set_keepalive()
  return json.decode(table.concat(chunks))
end

local function only(t, fields)
  if type(t) ~= "table" then return false end
  for k in pairs(t) do if not fields[k] then return false end end
  return true
end

local function clean(s)
  return type(s) == "string" and #s > 0 and #s <= 8192 and not s:find("%c")
end

local function uuid(s)
  return clean(s) and #s == 36 and s:match("^%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x$")
end

local function valid(d, conf)
  if not only(d, {decision=true, appId=true, environmentId=true, identity=true,
      originAuthorization=true, originHost=true, renewalCookie=true}) or d.decision ~= "allow"
      or not uuid(d.appId) or not (d.environmentId == null or uuid(d.environmentId))
      or not clean(d.originHost) or not clean(d.originAuthorization)
      or not d.originAuthorization:match("^Bearer [%w_-]+%.[%w_-]+%.[%w_-]+$") then return false end
  local label, suffix = d.originHost:match("^([a-z0-9%-]+)%.(.+)$")
  if not label or #label > 63 or label:find("^%-") or label:find("%-$")
      or suffix ~= conf.region .. "-vpc.fcapp.run" then return false end
  local user = d.identity
  if user ~= null and (not only(user, {userId=true,email=true,orgId=true}) or not clean(user.userId)
      or (user.email ~= nil and not clean(user.email)) or (user.orgId ~= nil and not clean(user.orgId))) then
    return false
  end
  local cookie = d.renewalCookie
  return cookie == null or (clean(cookie) and cookie:match(
    "^__teamclu_app_session=[%w._~%-]+; Path=/; HttpOnly; Secure; SameSite=Lax; Max%-Age=%d+$"))
end

local function contains(list, host)
  for _, value in ipairs(list) do if value == host then return true end end
end

local function under(path, prefix)
  return path == prefix or path:sub(1, #prefix+1) == prefix .. "/"
end

local function finish(status, location)
  kong.ctx.plugin.decision = status
  return kong.response.exit(status, nil, { ["Cache-Control"]="no-store", Location=location })
end

local function cookies(raw, input)
  local keep = {}
  for _, line in ipairs(type(raw) == "table" and raw or {raw}) do
    for part in line:gmatch("[^;]+") do
      local name, value = part:match("^%s*([^=%s]+)%s*=(.*)$")
      if name == session then
        if input.appSession then return false end
        input.appSession = value
      elseif name and name ~= "__teamclu_sso" then
        keep[#keep+1] = name .. "=" .. value
      end
    end
  end
  return table.concat(keep, "; ")
end

local hop = { connection=true, ["keep-alive"]=true, ["proxy-authorization"]=true,
  ["proxy-authenticate"]=true, ["proxy-connection"]=true, te=true, trailer=true, upgrade=true,
  ["x-mse-consumer"]=true, forwarded=true }
local function sanitize(headers, legacy)
  local req = kong.service.request
  local nominated = {}
  local connection = headers.connection
  for _, line in ipairs(type(connection) == "table" and connection or {connection}) do
    for name in line:lower():gmatch("[^,%s]+") do nominated[name] = true end
  end
  for name in pairs(headers) do
    local k = name:lower():gsub("_","-")
    local special = legacy and (k == "x-teamclu-action" or k == "x-teamclu-embed-token")
    if not special and (k:find("^x%-teamclu%-") or k:find("^x%-webauth%-")
        or k:find("^x%-forwarded%-") or hop[k] or (nominated[k] and k ~= "content-length" and k ~= "transfer-encoding")) then req.clear_header(name) end
  end
  -- Nginx owns Content-Length and Transfer-Encoding for the untouched request stream.
end

function plugin:access(conf)
  local v, ctx, req = ngx.var, kong.ctx.plugin, kong.service.request
  local headers, err = ngx.req.get_headers(100)
  if err or type(headers.host) ~= "string" then return finish(400) end
  local host = headers.host:lower():gsub(":443$", ""):gsub("%.$", "")
  if #host > 253 or not host:match("^[a-z0-9][a-z0-9.%-]*%.[a-z0-9%-]+$")
      or host:find("%.%.") or host:find("%.%-") or host:find("%-%.") or host:find("%-$")
      or host:match("^[%d.]+$") then return finish(400) end
  for label in host:gmatch("[^.]+") do
    if #label > 63 then return finish(400) end
  end
  local target = v.request_uri
  local path = target:match("^(/[^?]*)")
  if not path or #target > 8192 or target:find("[%c #]") or path:find("[%%\\;]") or path:find("//")
      or (path.."/"):find("/%.%./") or (path.."/"):find("/%./") or path ~= v.upstream_uri
      or target ~= path .. (v.args and "?"..v.args or "") then return finish(400) end
  local lower = path:lower()
  if under(lower,"/internal") or under(lower,"/v1/internal") or under(lower,"/v1/auth/signup")
      or contains(conf.reserved_hosts, host) then return finish(404) end

  local login = host == conf.login_host
  local direct = conf.direct and (conf.all_apps or contains(conf.direct_hosts,host))
  local route = kong.router.get_route()
  if not login and not direct and (not route or type(route.hosts) ~= "table" or #route.hosts == 0) then return finish(404) end
  local special = path == "/__teamclu/auth/callback" or path == "/__teamclu/auth/logout"
      or under(path,"/__teamclu/action") or path == "/__teamclu/sdk.js"
  if under(lower,"/__teamclu") and not special then return finish(404) end

  kong.service.set_retries(0)
  v.upstream_x_forwarded_host, v.upstream_x_forwarded_proto, v.upstream_x_forwarded_port = host, "https", "443"
  local legacy = login or special or not direct
  sanitize(headers, legacy)
  if legacy then
    ctx.decision = "legacy"
    req.set_header("Host",host)
    req.set_header("X-Teamclu-Apps-Only","1")
    return
  end

  local input = {host=host, requestTarget=target, method=kong.request.get_method(), requestId=v.request_id,
    embedToken=headers["x-teamclu-embed-token"]}
  local keep = cookies(headers.cookie, input)
  if not keep or type(input.embedToken) == "table" then return finish(400) end
  local start = ngx.now()
  local ok, d = pcall(authorize, conf, input)
  ctx.ms = math.floor((ngx.now()-start)*1000)
  if not ok or type(d) ~= "table" then return finish(503) end
  if d.decision == "respond" then
    if d.status == 302 and only(d,{decision=true,status=true,location=true}) and clean(d.location)
        and d.location:find("https://"..conf.login_host.."/",1,true) == 1 then return finish(302,d.location) end
    if only(d,{decision=true,status=true}) and (d.status == 400 or d.status == 403 or d.status == 404)
        then return finish(d.status) end
    return finish(503)
  end
  if not valid(d,conf) then return finish(503) end
  req.set_scheme("https")
  if not kong.service.set_tls_verify(true) then return finish(503) end
  kong.service.set_target(d.originHost,443)
  req.set_header("Host",d.originHost)
  req.clear_header("Cookie")
  if keep ~= "" then req.set_header("Cookie",keep) end
  if not headers["sec-fetch-site"] then
    local source = headers.origin or headers.referer
    local authority = type(source)=="string" and source:match("^https?://([^/?#]+)")
    if authority then
      req.set_header("Sec-Fetch-Site",authority:lower() == host and "same-origin" or "cross-site")
    end
  end
  if d.identity ~= null then
    req.set_header("X-Teamclu-User-Id",d.identity.userId)
    if d.identity.email then req.set_header("X-Teamclu-User-Email",d.identity.email) end
    if d.identity.orgId then req.set_header("X-Teamclu-Org-Id",d.identity.orgId) end
  end
  req.set_header("X-Teamclu-Origin-Authorization",d.originAuthorization)
  ctx.decision = "allow"
  if d.renewalCookie ~= null then ctx.renewal = d.renewalCookie end
end

function plugin:header_filter()
  local ctx, h = kong.ctx.plugin, ngx.header
  for _,name in ipairs({"Origin-Authorization","Origin-Version","Origin-Key","Origin-Token","Apps-Only","Readiness-Nonce","Internal-Denial"}) do
    h["X-Teamclu-"..name] = nil
  end
  if ctx.decision ~= "allow" then return end
  local disposition = h["Content-Disposition"]
  if type(disposition)=="string" and disposition:lower():match("^%s*attachment%s*$") then h["Content-Disposition"]=nil end
  local raw, keep = h["Set-Cookie"], {}
  for _,cookie in ipairs(type(raw)=="table" and raw or {raw}) do
    local name = cookie:match("^%s*([^=%s]+)")
    if name ~= session and name ~= "__teamclu_sso" then keep[#keep+1]=cookie end
  end
  if ctx.renewal then keep[#keep+1]=ctx.renewal end
  if #keep == 0 then h["Set-Cookie"]=nil else h["Set-Cookie"]=keep end
end

function plugin:log()
  local ctx, v = kong.ctx.plugin, ngx.var
  kong.log.info("id=",v.request_id," decision=",ctx.decision or "error"," auth_ms=",ctx.ms or 0,
    " upstream=",v.upstream_status or "-"," bytes=",v.body_bytes_sent or 0)
end

return plugin
