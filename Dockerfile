FROM node:22-bookworm-slim

RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates \
    xvfb \
    openbox \
    tint2 \
    pcmanfm \
    xfce4-terminal \
    mousepad \
    galculator \
    chromium \
    papirus-icon-theme \
    arc-theme \
    rofi \
    xdotool \
    scrot \
    ffmpeg \
    pulseaudio \
    pulseaudio-utils \
    dbus-x11 \
    adwaita-icon-theme \
    x11-utils \
    x11-xserver-utils \
    fonts-dejavu-core \
    xfwm4 \
    xfce4-panel \
    xfdesktop4 \
    thunar \
    xfce4-whiskermenu-plugin \
    xfce4-settings \
    xfce4-appfinder \
    xfce4-session \
    dbus-user-session \
    nmap \
    netcat-openbsd \
    whois \
    dnsutils \
    htop \
    curl \
    hydra \
    john \
    sqlmap \
    git \
    python3 \
    python3-venv \
    python3-tk \
    xclip \
    xsel \
    wmctrl \
    librsvg2-bin \
    qemu-system-x86 \
    qemu-system-gui \
    qemu-utils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --legacy-peer-deps

COPY . .

RUN npm run build

EXPOSE 3000

ENV PORT=3000
ENV NODE_ENV=production

CMD ["npx", "tsx", "server.ts"]
