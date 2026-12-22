# Forma Studio Standalone MCP Server

Pengganti mandiri (**drop-in replacement**) untuk `forma-mcp` Cloudflare Worker + Supabase `bb-endpoint` bawaan Forma Studio yang error / 404.

- **Tanpa dependency** (`npm install` nggak diperlukan) — cukup Node.js 18+.
- **Tanpa Supabase / Cloudflare** — seluruh mesh engine 3D sudah dibundel di `engine.mjs`.
- **Otomatis simpan scene** ke `./data/scenes.json` (bisa dimatikan dengan `DISABLE_PERSIST=1`).
- **Relay instan** untuk `run_code` (JS & Python) dan `take_screenshot` langsung di memori.

## Cara Menjalankan

### 1. Di Termux / Laptop / VPS
```bash
node server.mjs
```
Server langsung jalan di `http://localhost:8787`.
- Cek status: `http://localhost:8787/health`
- Endpoint MCP: `http://localhost:8787/?key=GANTI_DENGAN_KEY_16_SAMPAI_64_KARAKTER`

Kalau mau akses dari HP / internet (misalnya buat disambungin ke ChatGPT atau Claude):
- **Pakai Cloudflare Tunnel / ngrok**: `cloudflared tunnel --url http://localhost:8787`
- Atau **deploy ke Railway / Render / Fly.io** — tinggal upload folder ini, start command `node server.mjs` (otomatis baca env `PORT`).

## Cara Nyambungin ke Aplikasi Forma Studio

Di source code aplikasi Forma Studio (`app/src/main/assets/index.html` dan `vgate.js`), ganti URL default:
- Lama: `https://forma-mcp.freefirebooyah82818.workers.dev/`
- Baru: `https://URL-SERVER-KAMU.com/`

Endpoint ini 100% kompatibel dengan format request aplikasi Forma Studio:
- `GET /?key=<key>&since=<v>` — polling scene & permintaan screenshot
- `GET /?key=<key>&code=1` — polling eksekusi `run_code`
- `POST /?key=<key>` dengan `type: "scene" | "code" | "shot"` — push scene & hasil dari app
- `POST /?key=<key>` dengan JSON-RPC 2.0 MCP (`initialize`, `ping`, `tools/list`, `tools/call`)
