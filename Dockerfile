FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git curl jq ca-certificates \
    && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/v1.31.4/bin/linux/$(dpkg --print-architecture)/kubectl" \
    && chmod +x /usr/local/bin/kubectl \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g opencode-ai
COPY lib /app/lib
COPY dispatcher /app/dispatcher
COPY controller /app/controller
COPY job /job
RUN useradd -m -u 10001 agent && mkdir /work && chown agent /work
USER 10001
WORKDIR /app
# Dispatcher: node /app/dispatcher/server.mjs   Controller: node /app/controller/server.mjs   Job: /job/entrypoint.sh
CMD ["node", "/app/dispatcher/server.mjs"]
