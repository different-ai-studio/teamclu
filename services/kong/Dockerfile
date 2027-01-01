# Same immutable base as the existing Hangzhou Apps gateway.
FROM registry-vpc.cn-hangzhou.aliyuncs.com/teamclu/teamclu-services-kong-mirror@sha256:98a3d6e6556299938c20edb918fe427f9aceb77e391296f89a33ca4897c5d426
COPY plugins/teamclu-app-gateway/ /usr/local/share/lua/5.1/kong/plugins/teamclu-app-gateway/
ENV KONG_PLUGINS=bundled,teamclu-app-gateway
