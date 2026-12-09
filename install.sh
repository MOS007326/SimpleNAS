#!/bin/bash

# SimpleNAS v4.1.0 Automated Installer
# Supported OS: Debian 13 (Trixie), Ubuntu 24.04+

set -e

# --- Configuration ---
INSTALL_DIR="/opt/simplenas"
REPO_URL="https://github.com/MOS007326/SimpleNAS.git"

echo "🚀 Starting SimpleNAS v4.1.0 Installation..."

# 1. Check for root
if [ "$EUID" -ne 0 ]; then 
  echo "❌ Please run as root (use sudo)."
  exit 1
fi

# 2. Install System Dependencies
echo "📦 Installing system packages (mergerfs, snapraid, samba, wsdd, smartmontools)..."
apt-get update
apt-get install -y --no-install-recommends mergerfs snapraid samba samba-common-bin wsdd wsdd-server smartmontools parted attr nodejs npm git curl || \
apt-get install -y --no-install-recommends mergerfs snapraid samba samba-common-bin wsdd smartmontools parted attr nodejs npm git curl

# 3. Create Installation Directory
echo "📁 Setting up installation directory at $INSTALL_DIR..."
mkdir -p $INSTALL_DIR

# 4. Clone or Update Repo
if [ -d "$INSTALL_DIR/.git" ]; then
    echo "🔄 Updating existing installation..."
    cd $INSTALL_DIR
    git pull
else
    echo "📥 Cloning SimpleNAS repository..."
    git clone $REPO_URL $INSTALL_DIR
    cd $INSTALL_DIR
fi

# 5. Install Backend Dependencies
echo "⚙️ Setting up backend..."
cd $INSTALL_DIR/backend
npm install --omit=dev

# 6. Install Frontend Dependencies & Build
echo "🏗️ Building frontend (this may take a minute)..."
cd $INSTALL_DIR/frontend
npm install
npm run build

# 7. Setup Systemd Service
echo "🛠️ Configuring systemd service..."
cp $INSTALL_DIR/simplenas.service /etc/systemd/system/simplenas.service
systemctl daemon-reload
systemctl enable simplenas
systemctl enable --now wsdd-server 2>/dev/null || systemctl enable --now wsdd 2>/dev/null || true

# 8. Create Mount Points
echo "📂 Creating default mount points..."
mkdir -p /mnt/pool

# 9. Start Service
echo "🏁 Starting SimpleNAS service..."
systemctl restart simplenas

# 10. Success Message
IP_ADDR=$(hostname -I | awk '{print $1}')
echo ""
echo "#########################################################"
echo "🎉 SimpleNAS v4.1.0 Installation Complete!"
echo "#########################################################"
echo ""
echo "You can access your NAS dashboard at:"
echo "👉 http://$IP_ADDR"
echo ""
echo "Next Steps:"
echo "1. Open the dashboard in your browser."
echo "2. Go to 'Storage' to add your first drives."
echo "3. Enable a 'Share' to start copying files."
echo ""
echo "#########################################################"
