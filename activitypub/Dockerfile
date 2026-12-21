# Base images are pinned to a digest; .gitea/update moves the pins (and the
# lockfiles) once a new image has been published for 31 hours.
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# The private app's scripts, styles and icons, served from static/app next to dist/ (src/app/static.ts).
COPY static ./static
ENV NODE_OPTIONS=--disable-warning=ExperimentalWarning
ENV DB_PATH=/data/activitypub.db
ENV PORT=8090
# The image's own unprivileged user. Created here so a fresh volume is owned
# by it; an existing one needs a one-time chown to 1000:1000.
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8090
VOLUME ["/data"]
CMD ["node", "dist/main.js"]
