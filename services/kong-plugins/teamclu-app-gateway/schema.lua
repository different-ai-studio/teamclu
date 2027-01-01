local typedefs = require "kong.db.schema.typedefs"
local function hosts()
  return { type = "array", required = true, elements = typedefs.host }
end

return {
  name = "teamclu-app-gateway",
  fields = {
    { consumer = typedefs.no_consumer },
    { protocols = typedefs.protocols_http },
    { config = {
      type = "record",
      fields = {
        { namespace = { type = "string", required = true, one_of = { "teamclu-dev", "teamclu-prod" } } },
        { region = { type = "string", required = true, one_of = { "cn-hangzhou" } } },
        { login_host = typedefs.host { required = true } },
        { reserved_hosts = hosts() },
        { direct_hosts = hosts() },
        { all_apps = { type = "boolean", default = false } },
        { direct = { type = "boolean", default = false } },
        { connect_timeout = { type = "integer", default = 300, between = { 1, 2000 } } },
        { read_timeout = { type = "integer", default = 2000, between = { 1, 5000 } } },
      },
    } },
  },
}
