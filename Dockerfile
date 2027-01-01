FROM node:22-bookworm-slim

RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    xvfb \
    xdotool \
    scrot \
    ffmpeg \
    x11-utils \
    x11-xserver-utils \
    adwaita-icon-theme \
    fonts-dejavu-core \
    dbus-x11 \
    procps \
    psmisc \
    qemu-system-x86 \
    qemu-system-gui \
    qemu-utils \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb /usr/share/doc/* /usr/share/man/*

# Keep Docker builds fast (< 1 min) so Render & Railway never hit build timeouts.
# At runtime, the server downloads FossaPup64 9.5 (~409 MB) directly
# into the mounted persistent disk (/data on Railway, /var/data on Render, or /root/VM)
# so it runs on 1 GB RAM and fits inside Railway's 500 MB free Volume.
ARG PREFETCH_LINUX_ISO=0

RUN if [ "$PREFETCH_LINUX_ISO" = "1" ] || [ "$PREFETCH_LINUX_ISO" = "true" ]; then \
      mkdir -p /root/Downloads /root/VM && \
      URL="https://distro.ibiblio.org/puppylinux/puppy-fossa/fossapup64-9.5.iso" && \
      FINAL="/root/Downloads/fossapup64-9.5.iso" && \
      MIN_BYTES=410000000 && \
      PART="${FINAL}.part" && \
      for attempt in $(seq 1 10); do \
        curl --proto =http,https --proto-redir =http,https -fL -C - --retry 5 --retry-delay 2 --connect-timeout 25 --speed-time 60 --speed-limit 2048 -o "$PART" "$URL" || true; \
        SIZE=$(stat -c%s "$PART" 2>/dev/null || echo 0); \
        if [ "$SIZE" -ge "$MIN_BYTES" ]; then \
          mv -f "$PART" "$FINAL"; \
          break; \
        fi; \
        sleep 3; \
      done; \
    fi

WORKDIR /app

COPY package.json ./
RUN npm install --legacy-peer-deps && npm cache clean --force

COPY . .

RUN npm run build && date -u +%s-%N > /app/.deploy-id

EXPOSE 3000

ENV PORT=3000
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=224"
ENV VM_OS_PRESET="fossapup"
ENV VM_STORAGE_TO_RAM_PERCENT="60"
ENV RESET_STORAGE_ON_DEPLOY="1"
ENV AUTO_BOOT_VM="1"

CMD ["./node_modules/.bin/tsx", "server.ts"]
