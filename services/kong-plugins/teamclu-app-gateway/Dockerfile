# Same immutable base as the existing Hangzhou Apps gateway.
FROM docker.io/library/kong@sha256:98a3d6e6556299938c20edb918fe427f9aceb77e391296f89a33ca4897c5d426
LABEL org.opencontainers.image.source="https://github.com/different-ai-studio/teamclu"
COPY handler.lua schema.lua /usr/local/share/lua/5.1/kong/plugins/teamclu-app-gateway/
ENV KONG_PLUGINS=bundled,teamclu-app-gateway
