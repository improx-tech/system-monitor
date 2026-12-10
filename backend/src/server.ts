import express from 'express';
import http from 'http';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { config } from './config/environment';
import { socketService } from './services/socketService';
import authRoutes from './routes/authRoutes';
import activityRoutes from './routes/activityRoutes';
import adminRoutes from './routes/adminRoutes';
import employeeRoutes from './routes/employeeRoutes';
import { seedInitialAdmin } from './utils/seed';
import { startHeartbeatSupervisor } from './services/heartbeatService';

const app = express();
const server = http.createServer(app);

// Middleware
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Ensure upload and updates directory exist
if (!fs.existsSync(config.uploadDir)) {
  fs.mkdirSync(config.uploadDir, { recursive: true });
}
const updatesDir = path.join(__dirname, '../updates');
if (!fs.existsSync(updatesDir)) {
  fs.mkdirSync(updatesDir, { recursive: true });
}

// Serve uploaded screenshots, downloads & auto-update manifests statically
app.use('/uploads', express.static(config.uploadDir));
app.use(['/downloads', '/api/downloads'], express.static(path.join(__dirname, '../downloads')));
app.use(['/updates', '/api/updates'], express.static(updatesDir));

function getLatestWindowsInstaller(updatesDir: string): { filePath: string; fileName: string; version: string; sha512?: string } | null {
  const latestYmlPath = path.join(updatesDir, 'latest.yml');
  if (fs.existsSync(latestYmlPath)) {
    try {
      const yml = fs.readFileSync(latestYmlPath, 'utf-8');
      const verMatch = yml.match(/version:\s*([0-9]+\.[0-9]+\.[0-9]+)/i);
      const pathMatch = yml.match(/path:\s*([^\r\n]+)/i);
      const shaMatch = yml.match(/sha512:\s*([^\r\n]+)/i);
      if (pathMatch) {
        const fileName = pathMatch[1].trim();
        const filePath = path.join(updatesDir, fileName);
        if (fs.existsSync(filePath)) {
          return {
            filePath,
            fileName,
            version: verMatch ? verMatch[1].trim() : 'latest',
            sha512: shaMatch ? shaMatch[1].trim() : undefined
          };
        }
      }
    } catch (e) {}
  }

  if (fs.existsSync(updatesDir)) {
    const files = fs.readdirSync(updatesDir).filter(f => f.endsWith('.exe') && f.includes('Setup')).sort().reverse();
    if (files.length > 0) {
      const verMatch = files[0].match(/([0-9]+\.[0-9]+\.[0-9]+)/);
      return {
        filePath: path.join(updatesDir, files[0]),
        fileName: files[0],
        version: verMatch ? verMatch[1] : 'latest'
      };
    }
  }

  const downloadsDir = path.join(__dirname, '../downloads');
  if (fs.existsSync(downloadsDir)) {
    const files = fs.readdirSync(downloadsDir).filter(f => f.endsWith('.exe')).sort().reverse();
    if (files.length > 0) {
      const verMatch = files[0].match(/([0-9]+\.[0-9]+\.[0-9]+)/);
      return {
        filePath: path.join(downloadsDir, files[0]),
        fileName: files[0],
        version: verMatch ? verMatch[1] : 'latest'
      };
    }
  }

  return null;
}

// Direct Desktop Agent Download Route (Windows .exe)
app.get(['/download/agent', '/api/download/agent', '/download/agent/win'], (req, res) => {
  const latest = getLatestWindowsInstaller(updatesDir);
  if (latest) {
    res.download(latest.filePath, 'Improx-Agent-Setup.exe');
  } else {
    res.status(404).json({ error: 'Windows Agent installer binary not found on server.' });
  }
});

// One-Click Windows Cleanup & Clean Update Script (.bat) for PCs stuck on older versions
app.get(['/download/agent-fix', '/api/download/agent-fix'], (req, res) => {
  const latest = getLatestWindowsInstaller(updatesDir);
  if (!latest) {
    return res.status(404).json({ error: 'Windows Agent installer binary not found on server.' });
  }

  const forwardedProto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim();
  const host = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() || req.get('host') || 'monitor.improxtech.com';
  const proto = host.includes('improxtech.com') ? 'https' : (forwardedProto || req.protocol || 'https');
  // Use /api/download/agent (no spaces or %20) so cmd.exe never strips %2 as a batch argument
  const downloadUrl = `${proto}://${host}/api/download/agent`;
  const ver = latest.version;
  const shaCheck = latest.sha512
    ? `$stream = [IO.File]::OpenRead($env:SETUP_PATH); try { $hash = [Convert]::ToBase64String([Security.Cryptography.SHA512]::Create().ComputeHash($stream)) } finally { $stream.Close() }; if ($hash -ne '${latest.sha512}') { throw 'Downloaded installer checksum mismatch.' };`
    : `if ((Get-Item $env:SETUP_PATH).Length -lt 10000000) { throw 'Downloaded file is too small.' };`;

  const lines = [
    '@echo off',
    `title Improx Monitoring System - Clean Update Tool (v${ver})`,
    'echo ============================================================',
    `echo   Improx Monitoring System - Clean Update Tool (v${ver})`,
    'echo ============================================================',
    'echo.',
    'echo [1/5] Stopping any running old agent processes...',
    'taskkill /F /IM "Improx Monitoring System.exe" /T >nul 2>&1',
    'taskkill /F /IM "tracker_engine.exe" /T >nul 2>&1',
    'taskkill /F /IM "native_tracker.exe" /T >nul 2>&1',
    'timeout /t 2 /nobreak >nul',
    'echo [2/5] Removing old installed copies...',
    'if exist "%LOCALAPPDATA%\\Programs\\improx-monitor-agent\\Uninstall Improx Monitoring System.exe" (',
    '  "%LOCALAPPDATA%\\Programs\\improx-monitor-agent\\Uninstall Improx Monitoring System.exe" /S',
    '  timeout /t 4 /nobreak >nul',
    ')',
    'if exist "%LOCALAPPDATA%\\Programs\\Improx Monitoring System\\Uninstall Improx Monitoring System.exe" (',
    '  "%LOCALAPPDATA%\\Programs\\Improx Monitoring System\\Uninstall Improx Monitoring System.exe" /S',
    '  timeout /t 4 /nobreak >nul',
    ')',
    'if exist "%ProgramFiles%\\Improx Monitoring System\\Uninstall Improx Monitoring System.exe" (',
    '  "%ProgramFiles%\\Improx Monitoring System\\Uninstall Improx Monitoring System.exe" /S',
    '  timeout /t 4 /nobreak >nul',
    ')',
    'if exist "%ProgramFiles(x86)%\\Improx Monitoring System\\Uninstall Improx Monitoring System.exe" (',
    '  "%ProgramFiles(x86)%\\Improx Monitoring System\\Uninstall Improx Monitoring System.exe" /S',
    '  timeout /t 4 /nobreak >nul',
    ')',
    'rd /s /q "%LOCALAPPDATA%\\Programs\\improx-monitor-agent" >nul 2>&1',
    'rd /s /q "%LOCALAPPDATA%\\Programs\\Improx Monitoring System" >nul 2>&1',
    'rd /s /q "%ProgramFiles%\\Improx Monitoring System" >nul 2>&1',
    'rd /s /q "%ProgramFiles(x86)%\\Improx Monitoring System" >nul 2>&1',
    'echo [3/5] Clearing broken update caches (keeping saved login)...',
    'del /f /q "%APPDATA%\\improx-monitor-agent\\Improx-Update-*.exe" >nul 2>&1',
    'del /f /q "%APPDATA%\\improx-monitor-agent\\Improx-Update-*.part" >nul 2>&1',
    'rd /s /q "%LOCALAPPDATA%\\improx-monitor-agent-updater" >nul 2>&1',
    `echo [4/5] Downloading Improx Monitoring System v${ver}...`,
    `set "SETUP_PATH=%TEMP%\\Improx-Agent-Setup-${ver}.exe"`,
    'if exist "%SETUP_PATH%" del /f /q "%SETUP_PATH%" >nul 2>&1',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri '${downloadUrl}' -OutFile $env:SETUP_PATH -UseBasicParsing; ${shaCheck}"`,
    'if errorlevel 1 (',
    '  echo.',
    '  echo ERROR: Download or verification failed. Please check internet connection and try again.',
    '  pause',
    '  exit /b 1',
    ')',
    `echo [5/5] Installing Improx Monitoring System v${ver} silently...`,
    'start /wait "" "%SETUP_PATH%" /S --updated --force-run',
    'del /f /q "%SETUP_PATH%" >nul 2>&1',
    'timeout /t 2 /nobreak >nul',
    'tasklist /FI "IMAGENAME eq Improx Monitoring System.exe" 2>nul | find /I "Improx Monitoring System.exe" >nul',
    'if errorlevel 1 (',
    '  if exist "%LOCALAPPDATA%\\Programs\\improx-monitor-agent\\Improx Monitoring System.exe" (',
    '    start "" "%LOCALAPPDATA%\\Programs\\improx-monitor-agent\\Improx Monitoring System.exe"',
    '  ) else if exist "%LOCALAPPDATA%\\Programs\\Improx Monitoring System\\Improx Monitoring System.exe" (',
    '    start "" "%LOCALAPPDATA%\\Programs\\Improx Monitoring System\\Improx Monitoring System.exe"',
    '  )',
    ')',
    'echo.',
    `echo SUCCESS! Improx Monitoring System v${ver} is installed and running.`,
    'timeout /t 4 /nobreak >nul',
    'exit /b 0',
    ''
  ];

  res.setHeader('Content-Type', 'application/bat; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="Improx-Agent-Updater.bat"');
  return res.status(200).send(lines.join('\r\n'));
});

function getLatestMacInstaller(): string | null {
  const parseSemver = (name: string): [number, number, number] => {
    const m = name.match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  };

  const searchDirs = [
    updatesDir,
    path.join(__dirname, '../downloads'),
    path.join(__dirname, '../../desktop-agent/release')
  ];

  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    const dmgFiles = fs.readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.dmg'))
      .map((f) => {
        const fullPath = path.join(dir, f);
        return {
          fullPath,
          ver: parseSemver(f),
          mtimeMs: fs.statSync(fullPath).mtimeMs
        };
      })
      .sort((a, b) => {
        for (let i = 0; i < 3; i++) {
          if (b.ver[i] !== a.ver[i]) return b.ver[i] - a.ver[i];
        }
        return b.mtimeMs - a.mtimeMs;
      });

    if (dmgFiles.length > 0) {
      return dmgFiles[0].fullPath;
    }
  }

  return null;
}

// Direct Desktop Agent Download Route (macOS .dmg)
app.get(['/download/agent/mac', '/api/download/agent/mac'], (req, res) => {
  const foundPath = getLatestMacInstaller();

  if (foundPath) {
    res.download(foundPath, 'Improx-Agent-Setup.dmg');
  } else {
    res.status(404).json({ error: 'macOS Agent installer binary (.dmg) not found on server.' });
  }
});

// One-Line macOS Installer Script (curl -fsSL https://monitor.improxtech.com/api/download/agent/mac-install | bash)
app.get(['/download/agent/mac-install', '/api/download/agent/mac-install'], (req, res) => {
  const foundPath = getLatestMacInstaller();
  if (!foundPath) {
    return res.status(404).send('#!/usr/bin/env bash\necho "ERROR: macOS Agent .dmg not found on server." >&2\nexit 1\n');
  }

  const forwardedProto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim();
  const host = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() || req.get('host') || 'monitor.improxtech.com';
  const proto = host.includes('improxtech.com') ? 'https' : (forwardedProto || req.protocol || 'https');
  const downloadUrl = `${proto}://${host}/api/download/agent/mac`;

  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    'if [ "$(uname -s)" != "Darwin" ]; then',
    '  echo "ERROR: This installer is for macOS only (detected $(uname -s))." >&2',
    '  exit 1',
    'fi',
    '',
    'echo "============================================================"',
    'echo "  Improx Monitoring System - macOS Installer"',
    'echo "============================================================"',
    `DMG_URL="${downloadUrl}"`,
    'TMP_DIR="$(mktemp -d /private/tmp/improx_dl.XXXXXX)"',
    'MNT_DIR="/private/tmp/improx_mnt_$$"',
    'DMG_FILE="$TMP_DIR/Improx-Agent-Setup.dmg"',
    'DEST_APP="/Applications/Improx Monitoring System.app"',
    '',
    'cleanup() {',
    '  hdiutil detach "$MNT_DIR" -quiet 2>/dev/null || hdiutil detach "$MNT_DIR" -force -quiet 2>/dev/null || true',
    '  rm -rf "$TMP_DIR" 2>/dev/null || true',
    '}',
    'trap cleanup EXIT',
    '',
    'echo "[1/4] Downloading universal macOS installer..."',
    'curl -fL --progress-bar "$DMG_URL" -o "$DMG_FILE"',
    'xattr -cr "$DMG_FILE" 2>/dev/null || true',
    '',
    'echo "[2/4] Mounting disk image..."',
    'hdiutil attach "$DMG_FILE" -nobrowse -quiet -mountpoint "$MNT_DIR"',
    'APP_SRC="$(find "$MNT_DIR" -maxdepth 2 -name "*.app" | head -n 1)"',
    'if [ -z "$APP_SRC" ]; then',
    '  echo "ERROR: Could not find .app inside downloaded DMG." >&2',
    '  exit 1',
    'fi',
    '',
    'echo "[3/4] Installing into /Applications..."',
    'pkill -x "Improx Monitoring System" 2>/dev/null || true',
    'sleep 1',
    'if [ -w "/Applications" ]; then',
    '  rm -rf "$DEST_APP"',
    '  ditto "$APP_SRC" "$DEST_APP"',
    '  xattr -cr "$DEST_APP" 2>/dev/null || true',
    'else',
    '  sudo rm -rf "$DEST_APP"',
    '  sudo ditto "$APP_SRC" "$DEST_APP"',
    '  sudo xattr -cr "$DEST_APP" 2>/dev/null || true',
    'fi',
    '',
    'echo "[4/4] Launching Improx Monitoring System..."',
    'open "$DEST_APP"',
    'echo "SUCCESS! Improx Monitoring System installed and launched."',
    ''
  ];

  res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
  res.setHeader('Content-Disposition', 'inline; filename="install-improx-mac.sh"');
  return res.status(200).send(lines.join('\n'));
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'OK',
    service: 'Improx Monitoring System API',
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/activity', activityRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/employee', employeeRoutes);

// Serve Built Frontend React Web App (SPA Fallback)
const frontendDistPath = path.join(__dirname, '../../frontend/dist');
if (fs.existsSync(frontendDistPath)) {
  app.use(express.static(frontendDistPath));
  app.get('*', (req, res, next) => {
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/uploads') ||
      req.path.startsWith('/downloads') ||
      req.path.startsWith('/updates') ||
      req.path.startsWith('/download')
    ) {
      return next();
    }
    res.sendFile(path.join(frontendDistPath, 'index.html'));
  });
}

// Initialize WebSockets
socketService.initialize(server, config.corsOrigin);

import { purgeOldBackups } from './scripts/purgeOldBackups';
import { purgeExpiredData } from './scripts/purgeExpiredData';

// Start server
server.listen(config.port, async () => {
  console.log('====================================================');
  console.log('🚀 IMPROX MONITORING SYSTEM BACKEND ACTIVE');
  console.log('📡 Server listening on Port: ' + config.port);
  console.log('🌐 Environment: ' + config.nodeEnv);
  console.log('💾 Uploads Directory: ' + config.uploadDir);
  console.log('====================================================');

  await seedInitialAdmin();
  startHeartbeatSupervisor();

  // Run 60-day backup & retention purge on startup & every 24 hours
  purgeOldBackups();
  purgeExpiredData();
  setInterval(() => {
    purgeOldBackups();
    purgeExpiredData();
  }, 24 * 60 * 60 * 1000);
});

export { app, server };