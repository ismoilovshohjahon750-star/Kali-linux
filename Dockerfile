FROM node:22-bookworm-slim

RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    dosfstools \
    mtools \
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

# Pre-download and save Windows 8.1 ISO BEFORE copying app code so Docker/Railway caches this layer.
# On container startup, QEMU opens /root/Downloads/windows8.iso directly with zero download wait.
ARG PREFETCH_WIN8_ISO=1
ARG WIN8_ISO_URL="https://archive.org/download/win-8.1-english-x-32/Win8.1_English_x32.iso"

RUN if [ "$PREFETCH_WIN8_ISO" != "0" ] && [ "$PREFETCH_WIN8_ISO" != "false" ]; then \
      mkdir -p /root/Downloads /root/VM && \
      PART="/root/Downloads/windows8.iso.part" && \
      FINAL="/root/Downloads/windows8.iso" && \
      MIN_BYTES=3300000000 && \
      for attempt in $(seq 1 15); do \
        echo "[Win8 ISO Build] Downloading attempt $attempt/15..." && \
        curl --proto =http,https --proto-redir =http,https -fL -C - --retry 5 --retry-delay 2 --connect-timeout 25 --speed-time 45 --speed-limit 10240 -o "$PART" "$WIN8_ISO_URL" || true; \
        SIZE=$(stat -c%s "$PART" 2>/dev/null || echo 0); \
        echo "[Win8 ISO Build] Current size: $SIZE bytes"; \
        if [ "$SIZE" -ge "$MIN_BYTES" ]; then \
          mv -f "$PART" "$FINAL"; \
          break; \
        fi; \
        sleep 3; \
      done && \
      test -f "$FINAL" && \
      apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends wimtools p7zip-full && \
      (mkdir -p /tmp/wim && 7z e -y -o/tmp/wim "$FINAL" sources/install.wim sources/install.esd >/dev/null 2>&1 && \
        (wiminfo /tmp/wim/install.wim 2>/dev/null || wiminfo /tmp/wim/install.esd 2>/dev/null) > /root/Downloads/windows8.wiminfo.txt || true) && \
      rm -rf /tmp/wim && \
      DEBIAN_FRONTEND=noninteractive apt-get purge -y --auto-remove wimtools p7zip-full && \
      rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb /tmp/* && \
      qemu-img create -f qcow2 /root/VM/win8-disk.qcow2 14G; \
    fi

WORKDIR /app

COPY package.json ./
RUN npm install --legacy-peer-deps && npm cache clean --force

COPY . .

RUN npm run build

# Optional full build-time install or pre-installed .qcow2 baking (disabled by default to avoid Railway 30-min build timeout)
ARG PREINSTALL_WIN8=0
ARG WIN8_DISK_URL=""
ARG WIN8_BUILD_TIMEOUT_SEC=5400

RUN if [ "$PREINSTALL_WIN8" = "1" ] || [ "$PREINSTALL_WIN8" = "true" ] || [ -n "$WIN8_DISK_URL" ]; then \
      PREINSTALL_WIN8="1" \
      WIN8_DISK_URL="$WIN8_DISK_URL" \
      WIN8_ISO_URL="$WIN8_ISO_URL" \
      WIN8_BUILD_TIMEOUT_SEC="$WIN8_BUILD_TIMEOUT_SEC" \
      npx tsx scripts/build-win8-image.ts \
      && rm -rf /tmp/*; \
    fi

EXPOSE 3000

ENV PORT=3000
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=192"
ENV AUTO_BOOT_WIN8=1

CMD ["npx", "tsx", "server.ts"]
