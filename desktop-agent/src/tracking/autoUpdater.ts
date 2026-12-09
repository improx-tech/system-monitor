import { app } from 'electron';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { spawn } from 'child_process';
import axios from 'axios';

export type UpdateStatusKind =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'up-to-date'
  | 'error';

export interface UpdateStatusState {
  status: UpdateStatusKind;
  currentVersion: string;
  availableVersion?: string;
  progress?: number;
  mandatory?: boolean;
  message?: string;
}

export class AutoUpdateManager {
  private currentVersion = '1.0.10';
  private updatePending = false;
  private downloadedInstallerPath: string | null = null;
  private serverUrl = 'https://monitor.improxtech.com';
  private checkTimer: NodeJS.Timeout | null = null;
  private staggeredCheckTimer: NodeJS.Timeout | null = null;
  private scheduledVersion: string | null = null;
  private isCheckingOrDownloading = false;
  private onUpdateReady?: (version: string) => void;
  private onStatusChange?: (state: UpdateStatusState) => void;
  private minRequiredVersion = '1.0.0';
  private statusState: UpdateStatusState;

  constructor(
    serverUrl?: string,
    onUpdateReady?: (version: string) => void,
    onStatusChange?: (state: UpdateStatusState) => void
  ) {
    if (serverUrl) this.serverUrl = serverUrl.replace(/\/$/, '');
    this.onUpdateReady = onUpdateReady;
    this.onStatusChange = onStatusChange;
    try {
      this.currentVersion = app ? app.getVersion() : '1.0.10';
    } catch (e) {
      this.currentVersion = '1.0.10';
    }
    this.statusState = {
      status: 'idle',
      currentVersion: this.currentVersion
    };
  }

  public setServerUrl(url: string) {
    if (url) this.serverUrl = url.replace(/\/$/, '');
  }

  public getStatus(): UpdateStatusState {
    return { ...this.statusState };
  }

  private emitStatus(patch: Partial<UpdateStatusState>) {
    this.statusState = {
      ...this.statusState,
      currentVersion: this.currentVersion,
      ...patch
    };
    if (this.onStatusChange) {
      try {
        this.onStatusChange({ ...this.statusState });
      } catch (e) {}
    }
  }

  public startPeriodicChecks() {
    if (process.platform !== 'win32') return;
    if (this.checkTimer) clearInterval(this.checkTimer);
    // Stagger initial check between 10s and 45s so 500 office machines don't spike the server simultaneously
    const initialJitterMs = 10000 + Math.floor(Math.random() * 35000);
    setTimeout(() => {
      this.checkForUpdates(false);
    }, initialJitterMs);

    // Fallback check every 15 minutes with +/- 2 min jitter
    const intervalMs = 15 * 60 * 1000 + Math.floor(Math.random() * 120000);
    this.checkTimer = setInterval(() => {
      this.checkForUpdates(false);
    }, intervalMs);
  }

  /**
   * Called from 30s telemetry upload responses when backend advertises a newer latestVersion.
   * Spreads downloads across 5s-180s to avoid thundering herd on 500 PCs while updating quickly.
   */
  public notifyServerVersion(remoteVersion?: string, minRequiredVersion?: string) {
    if (process.platform !== 'win32') return;
    if (minRequiredVersion && this.isHigherVersion(minRequiredVersion, this.minRequiredVersion)) {
      this.minRequiredVersion = minRequiredVersion;
    }
    if (!remoteVersion || this.updatePending || this.isCheckingOrDownloading) return;
    if (!this.isHigherVersion(remoteVersion, this.currentVersion)) return;

    const mandatory = this.isHigherVersion(this.minRequiredVersion, this.currentVersion);
    if (this.statusState.status === 'idle' || this.statusState.status === 'up-to-date') {
      this.emitStatus({
        status: 'available',
        availableVersion: remoteVersion,
        mandatory,
        message: `Desktop Agent v${remoteVersion} is available.`
      });
    }

    if (this.scheduledVersion === remoteVersion && this.staggeredCheckTimer) return;

    this.scheduledVersion = remoteVersion;
    const delayMs = 5000 + Math.floor(Math.random() * 175000);
    console.log(`📢 Server advertised Desktop Agent v${remoteVersion} (current: v${this.currentVersion}). Scheduling update in ${Math.round(delayMs / 1000)}s...`);

    if (this.staggeredCheckTimer) clearTimeout(this.staggeredCheckTimer);
    this.staggeredCheckTimer = setTimeout(() => {
      this.staggeredCheckTimer = null;
      this.checkForUpdates(false);
    }, delayMs);
  }

  public async checkForUpdates(manual: boolean = false): Promise<boolean> {
    if (process.platform !== 'win32') {
      if (manual) {
        this.emitStatus({
          status: 'up-to-date',
          message: `You are on v${this.currentVersion}. macOS updates are installed via DMG.`
        });
      }
      return false;
    }

    if (manual && this.staggeredCheckTimer) {
      clearTimeout(this.staggeredCheckTimer);
      this.staggeredCheckTimer = null;
    }

    if (this.hasPendingUpdate()) {
      if (this.onUpdateReady && this.statusState.availableVersion) {
        this.onUpdateReady(this.statusState.availableVersion);
      }
      return true;
    }

    if (this.isCheckingOrDownloading) return false;
    this.isCheckingOrDownloading = true;

    if (manual) {
      this.emitStatus({
        status: 'checking',
        message: 'Checking for updates...'
      });
    }

    try {
      const manifestUrl = `${this.serverUrl}/updates/latest.yml?t=${Date.now()}`;
      console.log(`🔍 Auto-update check against: ${manifestUrl}`);

      const res = await axios.get(manifestUrl, { timeout: 15000 });
      if (!res.data) {
        if (manual) {
          this.emitStatus({ status: 'up-to-date', message: `You are on the latest version (v${this.currentVersion}).` });
        }
        return false;
      }

      const rawText = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      const versionMatch = rawText.match(/version:\s*([0-9]+\.[0-9]+\.[0-9]+)/i);
      const minVerMatch = rawText.match(/minRequiredVersion:\s*([0-9]+\.[0-9]+\.[0-9]+)/i);
      const exeMatch = rawText.match(/path:\s*([^\r\n]+)/i);
      const shaMatch = rawText.match(/sha512:\s*([^\r\n]+)/i);
      const sizeMatch = rawText.match(/size:\s*([0-9]+)/i);

      if (minVerMatch && this.isHigherVersion(minVerMatch[1], this.minRequiredVersion)) {
        this.minRequiredVersion = minVerMatch[1];
      }

      if (!versionMatch) {
        if (manual) {
          this.emitStatus({ status: 'up-to-date', message: `You are on the latest version (v${this.currentVersion}).` });
        }
        return false;
      }

      const remoteVersion = versionMatch[1];
      const remoteExeName = exeMatch ? exeMatch[1].trim() : `Improx Monitoring System Setup ${remoteVersion}.exe`;
      const expectedSha512 = shaMatch ? shaMatch[1].trim() : undefined;
      const expectedSize = sizeMatch ? parseInt(sizeMatch[1], 10) : undefined;
      const mandatory = this.isHigherVersion(this.minRequiredVersion, this.currentVersion);

      if (this.isHigherVersion(remoteVersion, this.currentVersion)) {
        console.log(`🚀 New Desktop Agent update found: v${remoteVersion} (current: v${this.currentVersion})`);
        this.emitStatus({
          status: 'available',
          availableVersion: remoteVersion,
          progress: 0,
          mandatory,
          message: `Desktop Agent v${remoteVersion} is available.`
        });
        const ready = await this.downloadUpdateSilently(remoteVersion, remoteExeName, expectedSha512, expectedSize, mandatory);
        if (ready && this.onUpdateReady) {
          this.onUpdateReady(remoteVersion);
        }
        return ready;
      } else {
        console.log(`✅ Desktop Agent is up to date (v${this.currentVersion}).`);
        this.emitStatus({
          status: 'up-to-date',
          availableVersion: undefined,
          progress: undefined,
          mandatory: false,
          message: `Desktop Agent v${this.currentVersion} is up to date.`
        });
      }
    } catch (e: any) {
      console.log('Silent auto-update check deferred:', e.message);
      if (manual) {
        this.emitStatus({
          status: 'error',
          message: `Could not check for updates: ${e.message || 'Network error'}`
        });
      }
    } finally {
      this.isCheckingOrDownloading = false;
    }
    return false;
  }

  public isHigherVersion(v1: string, v2: string): boolean {
    const parts1 = v1.split('.').map(Number);
    const parts2 = v2.split('.').map(Number);
    for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
      const num1 = parts1[i] || 0;
      const num2 = parts2[i] || 0;
      if (num1 > num2) return true;
      if (num1 < num2) return false;
    }
    return false;
  }

  public verifyInstallerFile(filePath: string, expectedSha512?: string, expectedSize?: number): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        if (!fs.existsSync(filePath)) return resolve(false);
        const stat = fs.statSync(filePath);
        if (stat.size <= 0) return resolve(false);
        if (expectedSize && stat.size !== expectedSize) {
          console.warn(`⚠️ Update size mismatch for ${filePath}: got ${stat.size}, expected ${expectedSize}`);
          return resolve(false);
        }
        if (!expectedSha512) return resolve(true);

        const hash = crypto.createHash('sha512');
        const stream = fs.createReadStream(filePath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => {
          const digest = hash.digest('base64');
          const matches = digest === expectedSha512;
          if (!matches) {
            console.warn(`⚠️ Update SHA-512 mismatch for ${filePath}`);
          }
          resolve(matches);
        });
        stream.on('error', () => resolve(false));
      } catch (e) {
        resolve(false);
      }
    });
  }

  private cleanupOldInstallers(userDataDir: string, keepFileName: string) {
    try {
      const files = fs.readdirSync(userDataDir);
      for (const file of files) {
        if (file.startsWith('Improx-Update-') && file !== keepFileName) {
          fs.unlinkSync(path.join(userDataDir, file));
        }
      }
    } catch (e) {}
  }

  private async downloadUpdateSilently(
    version: string,
    exeName: string,
    expectedSha512?: string,
    expectedSize?: number,
    mandatory: boolean = false
  ): Promise<boolean> {
    const userDataDir = app ? app.getPath('userData') : '.';
    const fileName = `Improx-Update-${version}.exe`;
    const tempPath = path.join(userDataDir, fileName);
    const partPath = `${tempPath}.part`;

    try {
      this.cleanupOldInstallers(userDataDir, fileName);

      if (fs.existsSync(tempPath)) {
        const valid = await this.verifyInstallerFile(tempPath, expectedSha512, expectedSize);
        if (valid) {
          this.downloadedInstallerPath = tempPath;
          this.updatePending = true;
          this.emitStatus({
            status: 'ready',
            availableVersion: version,
            progress: 100,
            mandatory,
            message: `Update v${version} is downloaded and ready to install.`
          });
          console.log(`✅ Verified existing update v${version} ready: ${tempPath}`);
          return true;
        }
        console.warn(`🗑️ Removing corrupt/incomplete cached update v${version}, re-downloading...`);
        try { fs.unlinkSync(tempPath); } catch (e) {}
      }

      if (fs.existsSync(partPath)) {
        try { fs.unlinkSync(partPath); } catch (e) {}
      }

      const downloadUrl = `${this.serverUrl}/updates/${encodeURIComponent(exeName)}`;
      console.log(`📥 Downloading update v${version} silently in background from ${downloadUrl}...`);
      this.emitStatus({
        status: 'downloading',
        availableVersion: version,
        progress: 0,
        mandatory,
        message: `Downloading Desktop Agent v${version}...`
      });

      const response = await axios({
        url: downloadUrl,
        method: 'GET',
        responseType: 'stream',
        timeout: 120000
      });

      const totalBytes = Number(response.headers['content-length']) || expectedSize || 0;
      let receivedBytes = 0;
      let lastEmittedPct = -1;

      response.data.on('data', (chunk: Buffer) => {
        receivedBytes += chunk.length;
        if (totalBytes > 0) {
          const pct = Math.min(99, Math.floor((receivedBytes / totalBytes) * 100));
          if (pct >= lastEmittedPct + 2) {
            lastEmittedPct = pct;
            this.emitStatus({
              status: 'downloading',
              availableVersion: version,
              progress: pct,
              mandatory,
              message: `Downloading Desktop Agent v${version} (${pct}%)...`
            });
          }
        }
      });

      const writer = fs.createWriteStream(partPath);
      response.data.pipe(writer);

      await new Promise<void>((resolve, reject) => {
        writer.on('finish', () => resolve());
        writer.on('error', (err) => reject(err));
        response.data.on('error', (err: any) => reject(err));
      });

      this.emitStatus({
        status: 'verifying',
        availableVersion: version,
        progress: 100,
        mandatory,
        message: `Verifying installer integrity for v${version}...`
      });

      const validDownload = await this.verifyInstallerFile(partPath, expectedSha512, expectedSize);
      if (!validDownload) {
        console.error(`❌ Downloaded update v${version} failed integrity verification. Deleting corrupt file.`);
        try { fs.unlinkSync(partPath); } catch (e) {}
        this.emitStatus({
          status: 'error',
          availableVersion: version,
          progress: 0,
          mandatory,
          message: `Download verification failed for v${version}. Click Update Now to retry.`
        });
        return false;
      }

      fs.renameSync(partPath, tempPath);
      this.downloadedInstallerPath = tempPath;
      this.updatePending = true;
      this.emitStatus({
        status: 'ready',
        availableVersion: version,
        progress: 100,
        mandatory,
        message: `Update v${version} is verified and ready to install.`
      });
      console.log(`✅ Update v${version} downloaded and SHA-512 verified at: ${tempPath}`);
      return true;
    } catch (e: any) {
      console.warn('Failed to download update silently:', e.message);
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch (err) {}
      this.emitStatus({
        status: 'error',
        availableVersion: version,
        progress: 0,
        mandatory,
        message: `Failed to download v${version}: ${e.message || 'Network error'}`
      });
      return false;
    }
  }

  public hasPendingUpdate(): boolean {
    return this.updatePending && !!this.downloadedInstallerPath && fs.existsSync(this.downloadedInstallerPath);
  }

  public applyUpdateIfPending(quitCurrentApp: boolean = true): boolean {
    if (!this.hasPendingUpdate() || !this.downloadedInstallerPath) return false;
    if (process.platform !== 'win32') return false;

    console.log(`🔄 Applying Desktop Agent silent update (${this.downloadedInstallerPath})...`);
    try {
      const userDataDir = app ? app.getPath('userData') : path.dirname(this.downloadedInstallerPath);
      const cmdPath = path.join(userDataDir, 'run-update.cmd');
      const logPath = path.join(userDataDir, 'updater.log');
      const installerPath = this.downloadedInstallerPath;
      const exePath = process.execPath;

      const escapeBat = (val: string) => val.replace(/%/g, '%%');

      // Write an independent batch updater script with logging so Electron exit never interrupts setup
      const batLines = [
        '@echo off',
        'setlocal',
        `set "INSTALLER=${escapeBat(installerPath)}"`,
        `set "EXE_PATH=${escapeBat(exePath)}"`,
        `set "LOCAL_EXE=%LOCALAPPDATA%\\Programs\\improx-monitor-agent\\Improx Monitoring System.exe"`,
        `set "ALT_EXE=%LOCALAPPDATA%\\Programs\\Improx Monitoring System\\Improx Monitoring System.exe"`,
        `set "LOG_FILE=${escapeBat(logPath)}"`,
        'echo [%DATE% %TIME%] Starting update script > "%LOG_FILE%"',
        'timeout /t 2 /nobreak >nul',
        'taskkill /F /IM "Improx Monitoring System.exe" /T >> "%LOG_FILE%" 2>&1',
        'taskkill /F /IM "tracker_engine.exe" /T >> "%LOG_FILE%" 2>&1',
        'taskkill /F /IM "native_tracker.exe" /T >> "%LOG_FILE%" 2>&1',
        'timeout /t 1 /nobreak >nul',
        'echo [%DATE% %TIME%] Running "%INSTALLER%" /S --updated --force-run >> "%LOG_FILE%"',
        'start /wait "" "%INSTALLER%" /S --updated --force-run >> "%LOG_FILE%" 2>&1',
        'echo [%DATE% %TIME%] Installer exit code: %errorlevel% >> "%LOG_FILE%"',
        'timeout /t 3 /nobreak >nul',
        'tasklist /FI "IMAGENAME eq Improx Monitoring System.exe" 2>nul | find /I "Improx Monitoring System.exe" >nul',
        'if errorlevel 1 (',
        '  echo [%DATE% %TIME%] Launching updated agent via fallback... >> "%LOG_FILE%"',
        '  if exist "%EXE_PATH%" (',
        '    start "" "%EXE_PATH%"',
        '  ) else if exist "%LOCAL_EXE%" (',
        '    start "" "%LOCAL_EXE%"',
        '  ) else if exist "%ALT_EXE%" (',
        '    start "" "%ALT_EXE%"',
        '  )',
        ') else (',
        '  echo [%DATE% %TIME%] Agent already running after installer relaunch. >> "%LOG_FILE%"',
        ')',
        '(goto) 2>nul & del /f /q "%~f0"',
        ''
      ];

      fs.writeFileSync(cmdPath, batLines.join('\r\n'), 'utf8');

      const child = spawn('cmd.exe', ['/d', '/c', 'start', '', '/min', cmdPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();

      this.updatePending = false;
      if (quitCurrentApp && app) {
        setTimeout(() => {
          app.quit();
        }, 300);
      }
      return true;
    } catch (e) {
      console.error('Failed to trigger silent update installer:', e);
      return false;
    }
  }
}
