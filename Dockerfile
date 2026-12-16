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

EXPOSE 3000

ENV PORT=3000
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=192"

CMD ["npx", "tsx", "server.ts"]
