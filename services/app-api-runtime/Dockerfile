# Supply the deployment's reviewed multi-platform Node 20+ image@sha256:digest.
# The default entrypoint validates a snapshot. Publishing requires an explicit override.
ARG NODE_IMAGE
FROM ${NODE_IMAGE} AS build
ARG NODE_IMAGE
RUN node -e 'if (!/^.+@sha256:[a-f0-9]{64}$/.test(process.argv[1])) process.exit(1)' "$NODE_IMAGE"
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
# Contract check requires the monorepo. Run npm run contract:check before docker build.
RUN ./node_modules/.bin/tsc -p tsconfig.json

FROM ${NODE_IMAGE} AS validate
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/main.js", "validate"]
