# Server AI Control

**Self-hosted Linux server dashboard dengan project workspace dan kontrol infrastruktur berbasis persetujuan.**

Server AI Control menyediakan satu dashboard web untuk memantau host Linux, melihat service dan container, mengelola project sederhana, menjalankan project dengan batas resource, membuat backup source, dan mencatat aktivitas. Integrasi AI bersifat opsional dan dinonaktifkan sampai pemilik server mengonfigurasikan provider API.

> Status rilis: `v0.2.2` — Debian 13, Node.js 22 atau lebih baru.

## Fitur

- **Server overview:** CPU, RAM, filesystem root, uptime, load average, proses, dan grafik penggunaan.
- **Service monitoring:** status service systemd yang dipilih administrator.
- **Docker inventory:** pembacaan daftar container melalui helper terbatas; operasi perubahan memerlukan allowlist root.
- **Project workspace:** template `node-api`, `express-api`, dan `static-web`; pembacaan dan penulisan source dibatasi ke workspace aplikasi.
- **Project runner:** menjalankan satu project terkelola pada satu waktu menggunakan akun Linux terpisah dan batas resource systemd.
- **Backup manager:** arsip source project dengan pengecualian file rahasia, dependency, repository metadata, dan log.
- **Audit log:** catatan aktivitas lokal dalam format JSON Lines.
- **AI assistant (opsional):** integrasi OpenAI Responses API dengan function calling dan approval untuk tindakan yang mengubah sistem.
- **Tema UI:** Light, Dark, Midnight, dan System.

## Persyaratan

| Komponen | Persyaratan |
|---|---|
| OS | Debian 13 (Trixie) |
| Arsitektur | amd64 atau arm64 |
| Init system | systemd |
| Runtime | Node.js 22+; Node.js 24 LTS direkomendasikan |
| Akses instalasi | Akun dengan hak `sudo` |
| Ruang disk | Minimal 2 GiB kosong disarankan; lebih besar diperlukan untuk project dan backup |
| Paket sistem | `curl`, `ca-certificates`, `xz-utils`, `acl`, `openssl`, `sudo`, `git` |

Aplikasi dashboard tidak memerlukan PostgreSQL, Redis, Docker, atau dependency npm tambahan. Docker bersifat opsional untuk fitur inventory container. Kebutuhan resource project yang dijalankan bergantung pada aplikasi pengguna.

## Instalasi baru

### 1. Pasang paket sistem

```bash
sudo apt update
sudo apt install -y ca-certificates curl xz-utils acl openssl sudo git
```

### 2. Pastikan Node.js 22+

Installer menerima Node.js 22 atau lebih baru dari `PATH`, atau binary resmi yang berada di bawah `/opt/nodejs/`.

Bila server belum memiliki versi yang sesuai, contoh berikut memasang Node.js `24.23.0` dari distribusi resmi. Periksa halaman [Node.js downloads](https://nodejs.org/en/download) untuk memilih versi LTS yang lebih baru bila tersedia.

```bash
NODE_VERSION=24.23.0

case "$(dpkg --print-architecture)" in
  amd64) NODE_ARCH=x64 ;;
  arm64) NODE_ARCH=arm64 ;;
  *) echo "Arsitektur belum didukung oleh contoh ini"; exit 1 ;;
esac

cd /tmp
curl -fLO "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
curl -fLO "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"

grep " node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz$" SHASUMS256.txt | sha256sum -c -

sudo install -d -m 0755 /opt/nodejs
sudo tar -xJf "node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" -C /opt/nodejs

/opt/nodejs/node-v${NODE_VERSION}-linux-${NODE_ARCH}/bin/node -v
```

Jangan lanjut bila verifikasi checksum tidak menghasilkan `OK` atau versi Node.js masih di bawah 22.

### 3. Clone repository

Ganti `OWNER` dengan nama akun atau organisasi GitHub tempat repository ini berada.

```bash
git clone https://github.com/OWNER/server-ai-control.git
cd server-ai-control
```

### 4. Jalankan installer

```bash
sudo bash scripts/install.sh
```

Installer akan:

- Membuat akun sistem `serverai` dan `sac-runner`.
- Memasang aplikasi ke `/opt/server-ai-control`.
- Membuat `.env` dengan credential dashboard acak.
- Memasang helper administrasi terbatas dan aturan `sudoers`.
- Membuat allowlist service/container awal yang konservatif.
- Membuat systemd service `server-ai-control` dan mengaktifkannya.

**Simpan password dashboard yang ditampilkan installer.** Password hanya ditampilkan pada terminal saat instalasi/upgrade. Jangan masukkan password atau token ke GitHub, issue publik, screenshot, atau chat.

### 5. Periksa service

```bash
sudo systemctl status server-ai-control --no-pager
curl -I http://127.0.0.1:3030
```

Dashboard secara default hanya bind ke `127.0.0.1:3030`; port tidak dibuka langsung ke jaringan publik.

## Akses dashboard

### Pilihan A — SSH port forwarding

Dari komputer klien:

```bash
ssh -N -L 3030:127.0.0.1:3030 SERVER_USER@SERVER_HOST
```

Biarkan sesi SSH tetap aktif, lalu buka `http://localhost:3030` di browser.

### Pilihan B — Reverse proxy atau Cloudflare Tunnel

Gunakan hostname khusus dan **pasang autentikasi di depan aplikasi terlebih dahulu**. Untuk Cloudflare Tunnel, buat Cloudflare Access self-hosted application dan policy yang hanya mengizinkan identitas administrator sebelum menambahkan published application route ke `http://127.0.0.1:3030`.

Jangan mengekspos port 3030 langsung ke internet. Pertahankan bind address `127.0.0.1` kecuali kamu memahami dan telah menerapkan kontrol akses jaringan yang sesuai.

## Konfigurasi

File konfigurasi berada di:

```text
/opt/server-ai-control/.env
```

Contoh variabel tersedia di [`.env.example`](.env.example). Installer membuat password dan session secret secara otomatis. Jangan commit file `.env`.

Variabel yang umum disesuaikan:

| Variabel | Keterangan |
|---|---|
| `HOST` | Alamat bind; default `127.0.0.1` |
| `PORT` | Port HTTP; default `3030` |
| `MANAGED_SERVICES` | Daftar service systemd yang ditampilkan/diperiksa |
| `DOCKER_READ_ENABLED` | Mengaktifkan inventory Docker read-only |
| `PROJECTS_DIR` | Direktori workspace project |
| `AUDIT_FILE` | Lokasi audit log |
| `BACKUP_DIR` | Lokasi arsip backup |

Setelah perubahan konfigurasi:

```bash
sudo systemctl restart server-ai-control
sudo systemctl status server-ai-control --no-pager
```

## Mengaktifkan AI (opsional)

AI tidak diperlukan untuk menjalankan dashboard monitoring dasar. Untuk mengaktifkannya nanti, siapkan API key di provider yang didukung dan isi variabel berikut langsung pada file `.env` di server:

```dotenv
OPENAI_API_KEY=YOUR_API_KEY
AI_MODEL=MODEL_ID_AVAILABLE_TO_YOUR_API_PROJECT
```

Kemudian restart service:

```bash
sudo systemctl restart server-ai-control
```

Gunakan model yang tersedia pada project API dan mendukung Responses API dengan function calling. Penggunaan OpenAI API ditagihkan terpisah dari langganan ChatGPT. Jangan memasukkan API key ke frontend, Git, log, issue publik, atau percakapan.

## Keamanan dan batasan

- Dashboard bind ke localhost secara default; gunakan SSH forwarding atau reverse proxy dengan autentikasi tambahan.
- Login dashboard menggunakan password acak dan session cookie.
- Tidak ada shell bebas atau perintah root arbitrer yang diekspos ke AI.
- Operasi yang mengubah project/server memerlukan approval melalui dashboard.
- Service yang dapat dikontrol dibatasi oleh `/etc/server-ai-control/services.allow`; default hanya service non-kritis yang dipilih administrator.
- Container yang dapat dikontrol dibatasi oleh `/etc/server-ai-control/docker-containers.allow`; daftar awal kosong.
- SSH, layanan akses jarak jauh, jaringan, container runtime, dan service dashboard dilindungi dari operasi stop/restart melalui helper.
- Project dijalankan menggunakan akun `sac-runner`, satu project aktif pada satu waktu, batas default 256 MiB RAM, 25% CPU, dan port localhost `3100–3999`.
- Isolasi systemd dan ACL mengurangi risiko, tetapi **bukan pengganti VM atau container sandbox penuh**. Proses project masih dapat mengakses jaringan sesuai kebijakan host. Jalankan hanya source code yang dipercaya.
- Backup mencakup source project, bukan keseluruhan OS atau database eksternal. Tinjau arsip sebelum memindahkannya ke lokasi lain.
- Docker inventory read-only tidak berarti dashboard memiliki akses Docker penuh. Jangan menambahkan container yang tidak dipercaya ke allowlist.

Untuk detail helper dan pengaturan allowlist, lihat [docs/SECURITY.md](docs/SECURITY.md).

## Mengelola service dan container

Service yang boleh dikontrol perlu ditambahkan satu per baris oleh administrator root:

```bash
sudo nano /etc/server-ai-control/services.allow
```

Container yang boleh start/stop/restart perlu dimasukkan satu per baris ke:

```bash
sudo nano /etc/server-ai-control/docker-containers.allow
```

Jangan masukkan service kritis, service akses jarak jauh, jaringan, Docker daemon, atau dashboard. Periksa nama target dan dampaknya sebelum mengizinkan operasi.

## Upgrade

Dari direktori clone repository:

```bash
git pull --ff-only
sudo bash scripts/upgrade.sh
```

Upgrade mempertahankan `.env`, data, dan workspace yang sudah ada, tetapi **merotasi password dashboard dan session secret**. Simpan password baru yang ditampilkan terminal. Backup konfigurasi lama dibuat di direktori `/root/`.

## Perintah operasional

```bash
# Status dashboard
sudo systemctl status server-ai-control --no-pager

# Log dashboard
sudo journalctl -u server-ai-control -f

# Restart dashboard
sudo systemctl restart server-ai-control

# Periksa ruang disk
df -h /

# Lihat ukuran workspace dan backup
sudo du -sh /opt/server-ai-control/workspace/projects /opt/server-ai-control/data/backups 2>/dev/null
```

## Troubleshooting

**Dashboard tidak aktif:**

```bash
sudo systemctl status server-ai-control --no-pager
sudo journalctl -u server-ai-control -n 100 --no-pager
```

**Node.js tidak ditemukan:**

```bash
node -v
find /opt/nodejs -type f -path '*/bin/node' -executable -print
```

Pastikan ada Node.js 22+ yang dapat ditemukan dari `PATH` atau di `/opt/nodejs/`.

**Docker inventory kosong:**

- Pastikan Docker Engine terpasang dan aktif bila fitur ini dibutuhkan.
- Periksa `DOCKER_READ_ENABLED=true` pada `.env`.
- Periksa log dashboard; jangan memberikan keanggotaan grup `docker` kepada akun dashboard sebagai jalan pintas.

**Project gagal dijalankan:**

```bash
sudo systemctl list-units 'sac-project-*' --all
sudo journalctl -u sac-project-NAMA_PROJECT -n 100 --no-pager
```

Pastikan project memiliki script `start`, port yang tersedia, dependency yang sesuai, dan kebutuhan resource tidak melebihi batas runner.

## Struktur dan lokasi runtime

| Path | Kegunaan |
|---|---|
| `/opt/server-ai-control` | Source aplikasi dan konfigurasi runtime |
| `/opt/server-ai-control/.env` | Secret dan konfigurasi lokal (jangan commit) |
| `/opt/server-ai-control/workspace/projects` | Project yang dikelola |
| `/opt/server-ai-control/data/backups` | Backup source project |
| `/opt/server-ai-control/data/audit.jsonl` | Audit log |
| `/etc/server-ai-control` | Allowlist dan konfigurasi helper |
| `/usr/local/sbin/sac-admin` | Helper administrasi terbatas |
| `/usr/local/sbin/sac-project-runner` | Helper project runner |

## Lisensi

MIT. Lihat [LICENSE](LICENSE).
