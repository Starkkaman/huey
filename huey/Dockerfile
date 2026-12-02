# Build context: the repository root (the add-on needs server/ and web/), e.g.
#   docker build -f huey/Dockerfile --build-arg BUILD_FROM=ghcr.io/home-assistant/amd64-base:3.21 .
# Installs pull the prebuilt image from GHCR (`image:` in config.yaml), so this only runs in CI.
ARG BUILD_FROM=ghcr.io/home-assistant/amd64-base:3.21

# --- build stage: plain JS output, so it runs on the build machine's own arch ---
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.base.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY test/fake-ha/package.json test/fake-ha/
RUN npm ci
COPY server server
COPY web web
RUN npm run build -w server && npm run build -w web \
 && mkdir -p /out/server /out/web \
 && cp -r server/dist server/package.json /out/server/ \
 && cp -r web/dist /out/web/ \
 && cd /out/server && npm install --omit=dev --no-package-lock --ignore-scripts

# --- runtime ---
FROM ${BUILD_FROM}
# Alpine 3.21 ships Node 22.
RUN apk add --no-cache nodejs
WORKDIR /app
COPY --from=build /out/ /app/
COPY huey/run.sh /run.sh
RUN chmod a+x /run.sh
CMD ["/run.sh"]

LABEL \
  io.hass.name="Huey" \
  io.hass.description="A colour wheel for every light in your home." \
  io.hass.type="addon" \
  io.hass.version="0.1.0" \
  org.opencontainers.image.source="https://github.com/Starkkaman/huey" \
  org.opencontainers.image.licenses="MIT"
