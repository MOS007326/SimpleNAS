# 🏠 SimpleNAS v4.0.0

SimpleNAS is a "Granny-friendly" storage appliance built on top of Debian. It provides a modern, responsive web interface to manage **MergerFS** (pooling) and **SnapRAID** (parity protection) with zero command-line interaction required after setup.

## 🚀 Quick Install

To install SimpleNAS on a fresh **Debian 13** or **Ubuntu 24.04+** system, run:

```bash
curl -sSL https://raw.githubusercontent.com/MOS007326/SimpleNAS/main/install.sh | sudo bash
```

---

## ✨ Features

- **Zero-Config Pooling**: MergerFS pool is automatically managed (`mnt-pool.mount`) and shared via Samba.
- **Bare-Metal Existing Drive Adoption**: Transplant existing SimpleNAS or SnapRAID data and parity drives onto a fresh server without formatting — preserving array slots even if SATA cables are shuffled or a drive failed simultaneously.
- **Windows Network Discovery**: Integrated `wsdd-server` / `wsdd` so your NAS appears natively in Windows Explorer.
- **Hardened Ghost Drive Protection**: Persistent hardware Serial IDs plus `chmod 000` + `chattr +i` locks on unmounted mountpoints prevent even `root`/Samba from writing onto the OS disk when a drive is missing.
- **Disaster Recovery Wizard & Graceful Failure Guard**: Interactive step-by-step UI to rebuild replacement drives, while blocking impossible/uninitialized rebuilds before wiping disks and offering clean drive retirement/re-baselining.
- **Swap Parity & Dual-Parity Support**: Safely upgrade parity drives or run dual parity with stable slot assignments.
- **Magic Undelete**: Recover accidentally deleted files directly from parity via the UI.
- **S.M.A.R.T. Monitoring**: Real-time temperature and health tracking.
- **Safety Valve & Mid-Job Resilience**: Automated syncs abort if drives are missing or deletions exceed threshold, and in-flight SnapRAID jobs survive service restarts (`KillMode=process`).

---

## 🔒 Network & Security Notes

- **Trusted LAN Appliance**: The SimpleNAS web dashboard runs unauthenticated on port `80` and is designed for trusted local home networks. Do **not** expose port `80` directly to the public internet.
- **Windows 11 Shares**: Windows 11 (24H2+) blocks unauthenticated Guest SMB shares by default — use **Password Protected (Private)** mode on the **Shares** tab with user `simplenas` for reliable drive mapping (`Map network drive`).

---

## 🛠️ Requirements

- **OS**: Debian 13 (Recommended) or Ubuntu 24.04+.
- **Hardware**: Any x86_64 system with at least 2GB RAM.
- **Disks**: At least one data disk and one parity disk (parity must be >= largest data disk).

---

## 🏗️ Manual Setup (Developers)

If you prefer to install manually:

1. **Clone the repo**: `git clone https://github.com/MOS007326/SimpleNAS.git`
2. **Install Backend**:
   ```bash
   cd backend
   npm install
   node server.js
   ```
3. **Install Frontend**:
   ```bash
   cd frontend
   npm install
   npm run build
   ```

---

## 📄 License

MIT
