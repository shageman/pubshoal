# Base images are pinned to a digest; .gitea/update moves the pins (and the
# lockfile) once a new image has been published for 31 hours.
FROM rust:1-trixie@sha256:d8efef4176c256ac3b3a94cb964ce570e37906df5a818b4e8a0993a886b5932f AS build
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY tests ./tests
RUN cargo build --release --locked --bin webmentions

FROM debian:trixie-slim@sha256:353279db7fe205451ab3aaf24621c31ce51c344b72fc8a1e9e8003dc03833747
# curl is for the compose healthcheck; libcurl4t64 is the push client's transport.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl libcurl4t64 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/target/release/webmentions /usr/local/bin/webmentions
# An unprivileged user with a fixed uid, so the volume's chown (1000:1000)
# stays valid across rebuilds. Created before VOLUME so a fresh volume is owned by it.
RUN groupadd --system --gid 1000 webmentions \
    && useradd --system --uid 1000 --gid 1000 --no-create-home webmentions \
    && mkdir /data && chown webmentions:webmentions /data
USER webmentions
ENV DB_PATH=/data/webmentions.db
ENV LISTEN_ADDR=0.0.0.0:8080
EXPOSE 8080
VOLUME ["/data"]
ENTRYPOINT ["/usr/local/bin/webmentions"]
