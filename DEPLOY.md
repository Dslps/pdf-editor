# Deploying pdf-editor on a local network

Administrator guide: installing on a server, starting with the system, connecting users, updating, troubleshooting.
Russian version: [docs/ru/DEPLOY.md](docs/ru/DEPLOY.md). Guide for end users (Russian): [docs/ru/ПОЛЬЗОВАТЕЛЯМ.md](docs/ru/ПОЛЬЗОВАТЕЛЯМ.md).

## 1. How it works

```
 User's computer (browser)                      Server on the local network
 ┌──────────────────────────────────┐   HTTP    ┌──────────────────────────────┐
 │ editor UI (React)                │ ◄──────── │ node serve.js                │
 │ PDF engine (MuPDF, WebAssembly)  │   only    │ serves the files in dist/:   │
 │ recognition (Tesseract, OCR)     │  program  │ app, fonts, OCR models       │
 │ THE OPEN PDF LIVES ONLY HERE     │   files   │ (stores nothing, accepts     │
 └──────────────────────────────────┘           │  nothing from users)         │
                                                └──────────────────────────────┘
```

- The server only hands out the application files. **PDF documents are never uploaded to it**: a file is opened,
  edited and saved in the user's browser, on the user's computer.
- Consequently there is nothing to back up on the server, no database, no user accounts; the server load is close
  to zero; all the heavy work runs on the user's computer.
- Neither the server nor the users need internet access. Every component, OCR models included, is in `dist/`.

## 2. Requirements

| | Minimum | Notes |
|---|---|---|
| Server OS | Windows 10/11, Windows Server 2016+, or Linux with systemd | an ordinary always-on PC works too |
| Node.js on the server | 18 or newer | runtime only; `npm install` is **not** needed to run |
| Disk space | ~350 MB | ~190 MB of it are OCR models (one copy in `dist/`, one in `public/`); running needs only `serve.js` and `dist/` (~120 MB) |
| Server memory | ~100 MB | tested: 10 simultaneous downloads do not increase it |
| Port | TCP 8765 (configurable) | allow inbound in the firewall (the install script does it) |
| User's browser | current Google Chrome or Microsoft Edge | tested on Chrome; Firefox 115+ should work but was not tested |
| User's computer | 4 GB RAM, 8 GB recommended | browser memory grows on large documents (hundreds of pages, A0) |

What every user downloads: ~15 MB on the first visit (application and fonts), plus ~97 MB on the first OCR run
(engine and models). After that the browser uses its cache and only revalidates with the server
(`304 Not Modified`, no re-download).

## 3. Getting the application

Two ways, same result — a folder with `serve.js` and a built `dist/`:
- **A release archive** (`pdf-editor.zip`, already contains `dist/`) — just unpack it, no internet needed.
- **From GitHub** — on any computer with internet:
  ```
  git clone https://github.com/Dslps/pdf-editor.git
  cd pdf-editor
  npm install
  npm run build
  ```
  The `pdf-editor` folder (with `dist/`) can then be copied to an offline server; `node_modules` is not needed to run.

## 4. Installing on Windows

### 4.1. Preparation
1. Install Node.js 18+ from https://nodejs.org (LTS, default installer). Check in a command prompt:
   `node --version` must print `v18…` or newer.
2. Put the application (section 3) into a permanent folder, e.g. `C:\pdf-editor`. A path without spaces and non-Latin
   characters is the safest choice (it works with them too, but there are fewer surprises with permissions and scripts).
3. The folder must contain `dist\index.html` — that is the built application.

### 4.2. Trial run
Double-click `start-network.bat`. The window shows the addresses, for example:
```
  на этом компьютере:  http://localhost:8765/
  из локальной сети:   http://192.168.1.10:8765/
```
(The server prints its messages in Russian: "on this computer" / "from the local network".)
Open `http://192.168.1.10:8765/` from another computer on the network. If it does not open, Windows has most likely asked
for a firewall permission for Node.js (the dialog may be hidden behind other windows) or the port is closed;
section 4.3 solves this. Close the window to stop the trial server.

### 4.3. Permanent operation (start with Windows)
1. Open the `deploy\windows` folder.
2. Right-click `install-service.bat` → **Run as administrator**.
3. The script:
   - checks Node.js and `dist\index.html`;
   - creates the Task Scheduler task `PDF-Editor`: runs at system startup as `SYSTEM`, without any user logged on,
     with no run-time limit, restarting automatically after a failure (every minute);
   - adds an inbound firewall rule for the Domain and Private profiles (`PDF-Editor TCP 8765`);
   - starts the server and checks that it responds;
   - prints the addresses for users.

Another port: run `install-service.bat 8080` from an administrator command prompt.

> Why Task Scheduler and not a "service": Node.js cannot be a Windows service without third-party tools (NSSM etc.).
> An "at startup, as SYSTEM" task behaves the same way: it starts before anyone logs on and restarts after failures.

**Status:** Task Scheduler → Library → `PDF-Editor` (Status: Running), or `http://localhost:8765/` in a browser on the server.
**Stop / start:** same place, right-click → End / Run.
**Remove:** `deploy\windows\uninstall-service.bat` as administrator (removes the task and the firewall rule; program files stay).

> If the server's network profile is Public, the firewall rule does not cover it — by design. Switch the network to
> Private (Settings → Network → connection properties) or add the profile to the rule manually.

## 5. Installing on Linux (systemd)

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin pdfeditor
unzip pdf-editor.zip -d /tmp                    # release archive or a built clone (section 3)
sudo mkdir -p /opt/pdf-editor
sudo cp -r /tmp/pdf-editor/serve.js /tmp/pdf-editor/dist /tmp/pdf-editor/deploy /opt/pdf-editor/
sudo chown -R root:root /opt/pdf-editor && sudo chmod -R a+rX /opt/pdf-editor
node --version                                  # 18+
sudo cp /opt/pdf-editor/deploy/linux/pdf-editor.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now pdf-editor
systemctl status pdf-editor                     # active (running)
curl -I http://localhost:8765/                  # HTTP/1.1 200 OK
```
The `source.tar.gz` from the About page is not an installation package: it contains only sources, without the built
`dist/` and the OCR models (those come from `npm install && npm run build`, section 3).

If `node` is not at `/usr/bin/node` (e.g. installed via nvm), fix the path in `ExecStart` (`which node`).
Firewall: `sudo ufw allow from 192.168.0.0/16 to any port 8765 proto tcp` (use your subnet) or the firewalld
equivalent. Log: `journalctl -u pdf-editor`.

The service runs as an unprivileged user with read-only access to the program folder.

## 6. Connecting users

1. Give users the address `http://<server-IP-or-name>:8765/`. A computer name (`http://SERVER01:8765/`) is more
   convenient if DNS/NetBIOS works on your network; otherwise use the IP. Pin the server's IP (DHCP reservation).
2. You can distribute a shortcut: a file `PDF-editor.url` with
   ```
   [InternetShortcut]
   URL=http://192.168.1.10:8765/
   ```
3. Hand out the user guide [docs/ru/ПОЛЬЗОВАТЕЛЯМ.md](docs/ru/ПОЛЬЗОВАТЕЛЯМ.md). Its key point: **a saved file is
   downloaded to the user's computer** (Downloads); nothing is kept on the server.

Nothing needs to be configured on users' computers — only a browser.

## 7. Server options

```
node serve.js [--host ADDRESS] [--port PORT] [--log]
```
| Option | Default | Meaning |
|---|---|---|
| `--host` (or `HOST`) | `127.0.0.1` | `127.0.0.1` — this computer only; `0.0.0.0` — all network addresses; or a specific server IP |
| `--port` (or `PORT`) | `8765` | ports below 1024 (e.g. 80) need administrator/root rights |
| `--log` (or `LOG=1`) | off | request log to the console: time, client IP, path, status |

For the Windows task, options are in Task Scheduler (Actions → arguments) or reinstall with another port.
For Linux, edit `ExecStart` in the unit file, then `systemctl daemon-reload && systemctl restart pdf-editor`.

The server answers only GET/HEAD, never leaves the `dist/` folder and accepts no uploads.

## 8. HTTPS (optional)

HTTPS is not required inside the network: the editor is fully functional over `http://` (tested, OCR included).
If your security policy requires HTTPS, put a reverse proxy with your certificate in front and keep the editor on
`127.0.0.1`. nginx example:
```nginx
server {
    listen 443 ssl;
    server_name pdf.example.local;
    ssl_certificate     /etc/ssl/pdf.crt;
    ssl_certificate_key /etc/ssl/pdf.key;
    location / {
        proxy_pass http://127.0.0.1:8765;
        proxy_set_header Host $host;
    }
}
```
In this setup run `serve.js` with `--host 127.0.0.1` (on Linux, edit `ExecStart`) so it cannot be reached bypassing the proxy.

## 9. Updating

1. Stop the server (Windows: Task Scheduler → `PDF-Editor` → End; Linux: `systemctl stop pdf-editor`).
2. Replace the program files with the new version (at least `serve.js` and the whole `dist/` folder — delete the old
   `dist/` rather than copying over it).
3. Start the server again.

Users only need to reload the page (F5). Old versions do not stick: the start page is always revalidated and the
application files have unique names in every build.

## 10. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `localhost:8765` opens on the server but not from other PCs | the server runs without `--host 0.0.0.0` (plain `start.bat`) — use `start-network.bat` or the task; or the port is closed — check the firewall rule and the network profile (4.3) |
| "Порт 8765 уже занят" (port already in use) | the editor is already running (task and manual start at once) or another program uses the port — stop the extra one or use `--port 8766` |
| "Нет собранного приложения … dist/index.html" (no built application) | the archive was not fully unpacked or `dist/` was deleted — unpack again or run `npm run build` |
| The `PDF-Editor` task is Ready, not Running | Node.js was reinstalled to another folder — run `install-service.bat` again; log: Task Scheduler → task → History (enable All Tasks History) |
| `install-service.bat` closes at once / "Нужны права администратора" | right-click → Run as administrator |
| The page opens but stays blank | very old browser — update Chrome/Edge; the browser console (F12) shows the error |
| The first OCR run is slow to start | the browser downloads the models (~93 MB); later runs use the cache |
| A user "cannot find" the saved file | it is in Downloads on the user's computer; nothing is saved to the server |

Quick check from any computer on the network: `curl -I http://<server>:8765/` → `HTTP/1.1 200 OK`.

## 11. Security

- The server neither stores nor receives documents — there is nothing to leak from it; the log (`--log`) contains only
  requests for application files.
- There is no login: the application is available to everyone who can reach the server. To restrict access, narrow the
  firewall rule to the required subnets/addresses (rule properties → Scope) or use a proxy with authentication.
- Signed documents: the editor warns that the signature becomes invalid after changes.

## 12. Licenses — what to comply with

The application is built on MuPDF (**GNU AGPL-3.0**). When users work with it over a network, AGPL requires giving
them a way to obtain the program's source code. This is already done: the **ⓘ** button on the right of the toolbar
opens the About page with a link to `source.tar.gz`, which is rebuilt automatically on every `npm run build`. If you
change the code, rebuild so the archive matches the running version. The other components (React — MIT, Tesseract —
Apache-2.0, fonts — OFL) only require keeping their licenses, which ship next to them and are listed on the same page.

AGPL does not forbid use inside an organization and requires no fees. If you plan to distribute the program outside
the organization or offer it as a service to external users, study the AGPL terms (or Artifex's commercial license)
separately. This section is not legal advice.

## 13. For developers

```bash
git clone https://github.com/Dslps/pdf-editor.git && cd pdf-editor
npm install          # once, needs internet; copies the OCR engine into public/ocr
npm run dev          # development with hot reload: http://localhost:5173
npm run build        # build into dist/ + source archive dist/source.tar.gz
npm test             # core checks without a browser (~3–4 min)
node serve.js --host 0.0.0.0   # then browser checks:
APP_URL=http://<address>:8765/ node e2e/e2e-new.mjs
APP_URL=http://<address>:8765/ node e2e/lan-check.mjs
```
More about the internals: [README.md](README.md).
