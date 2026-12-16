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
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb

WORKDIR /app

COPY package.json ./
RUN npm install --legacy-peer-deps && npm cache clean --force

COPY . .

RUN npm run build

# Download, unattended-install Windows 8.1 into /root/VM/win8-disk.qcow2, compact it,
# and remove the 3.11 GB ISO + temporary tools in the SAME layer so zero extra bytes stay in the image.
ARG PREINSTALL_WIN8=1
ARG WIN8_DISK_URL=""
ARG WIN8_ISO_URL="https://archive.org/download/win-8.1-english-x-32/Win8.1_English_x32.iso"
ARG WIN8_BUILD_TIMEOUT_SEC=5400

RUN if [ "$PREINSTALL_WIN8" != "0" ] && [ "$PREINSTALL_WIN8" != "false" ]; then \
      apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        dosfstools \
        mtools \
        wimtools \
        p7zip-full \
      && PREINSTALL_WIN8="$PREINSTALL_WIN8" \
         WIN8_DISK_URL="$WIN8_DISK_URL" \
         WIN8_ISO_URL="$WIN8_ISO_URL" \
         WIN8_BUILD_TIMEOUT_SEC="$WIN8_BUILD_TIMEOUT_SEC" \
         npx tsx scripts/build-win8-image.ts \
      && DEBIAN_FRONTEND=noninteractive apt-get purge -y --auto-remove \
        dosfstools \
        mtools \
        wimtools \
        p7zip-full \
      && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb /tmp/*; \
    fi

EXPOSE 3000

ENV PORT=3000
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=192"
ENV AUTO_BOOT_WIN8=1

CMD ["npx", "tsx", "server.ts"]
