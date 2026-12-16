FROM node:22-bookworm-slim

RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    dosfstools \
    mtools \
    wimtools \
    p7zip-full \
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
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb

WORKDIR /app

COPY package.json ./
RUN npm install --legacy-peer-deps && npm cache clean --force

COPY . .

RUN npm run build

# Optional build-time Windows 8.1 baking:
# Defaults to PREINSTALL_WIN8=0 so Railway builds finish in ~1 minute without hitting Railway's 30-min build timeout.
# On container startup (AUTO_BOOT_WIN8=1), the server automatically runs hands-free Autounattend.xml install
# or downloads WIN8_DISK_URL and boots straight into the Windows 8.1 Desktop!
# Set build arg PREINSTALL_WIN8=1 (or pass WIN8_DISK_URL) on KVM hosts/Pro builders to bake win8-disk.qcow2 at build time.
ARG PREINSTALL_WIN8=0
ARG WIN8_DISK_URL=""
ARG WIN8_ISO_URL="https://archive.org/download/win-8.1-english-x-32/Win8.1_English_x32.iso"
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
