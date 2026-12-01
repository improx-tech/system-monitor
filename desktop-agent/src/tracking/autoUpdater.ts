import { app } from 'electron';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import axios from 'axios';

export class AutoUpdateManager {
  private currentVersion = '1.0.1';
  private updatePending = false;
  private downloadedInstallerPath: string | null = null;
  private serverUrl = 'https://monitor.improxtech.com';
  private checkTimer: NodeJS.Timeout | null = null;

  constructor(serverUrl?: string) {
    if (serverUrl) this.serverUrl = serverUrl.replace(/\/$/, '');
    try {
      this.currentVersion = app ? app.getVersion() : '1.0.0';
    } catch (e) {
      this.currentVersion = '1.0.0';
    }
  }

  public setServerUrl(url: string) {
    if (url) this.serverUrl = url.replace(/\/$/, '');
  }

  public startPeriodicChecks() {
    if (this.checkTimer) clearInterval(this.checkTimer);
    // Stagger initial check between 15s and 120s so 500 office machines don't spike the server simultaneously
    const initialJitterMs = 15000 + Math.floor(Math.random() * 105000);
    setTimeout(() => {
      this.checkForUpdates();
    }, initialJitterMs);

    // Check for updates every 1 hour with +/- 5 min jitter
    const intervalMs = 3600000 + Math.floor(Math.random() * 300000);
    this.checkTimer = setInterval(() => {
      this.checkForUpdates();
    }, intervalMs);
  }

  public async checkForUpdates(): Promise<boolean> {
    try {
      const manifestUrl = `${this.serverUrl}/updates/latest.yml`;
      console.log(`🔍 Silent auto-update check against: ${manifestUrl}`);
      
      const res = await axios.get(manifestUrl, { timeout: 10000 });
      if (!res.data) return false;

      const rawText = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      const versionMatch = rawText.match(/version:\s*([0-9]+\.[0-9]+\.[0-9]+)/i);
      const exeMatch = rawText.match(/path:\s*([^\r\n]+)/i);

      if (!versionMatch) return false;
      const remoteVersion = versionMatch[1];
      const remoteExeName = exeMatch ? exeMatch[1].trim() : `Improx Monitoring System Setup ${remoteVersion}.exe`;

      if (this.isHigherVersion(remoteVersion, this.currentVersion)) {
        console.log(`🚀 New Desktop Agent update found: v${remoteVersion} (current: v${this.currentVersion})`);
        await this.downloadUpdateSilently(remoteVersion, remoteExeName);
        return true;
      } else {
        console.log(`✅ Desktop Agent is up to date (v${this.currentVersion}).`);
      }
    } catch (e: any) {
      console.log('Silent auto-update check deferred:', e.message);
    }
    return false;
  }

  private isHigherVersion(v1: string, v2: string): boolean {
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

  private async downloadUpdateSilently(version: string, exeName: string) {
    try {
      const downloadUrl = `${this.serverUrl}/updates/${encodeURIComponent(exeName)}`;
      const userDataDir = app ? app.getPath('userData') : '.';
      const tempPath = path.join(userDataDir, `Improx-Update-${version}.exe`);

      if (fs.existsSync(tempPath)) {
        this.downloadedInstallerPath = tempPath;
        this.updatePending = true;
        console.log(`✅ Update v${version} already downloaded: ${tempPath}`);
        return;
      }

      console.log(`📥 Downloading update v${version} silently in background from ${downloadUrl}...`);
      const response = await axios({
        url: downloadUrl,
        method: 'GET',
        responseType: 'stream'
      });

      const writer = fs.createWriteStream(tempPath);
      response.data.pipe(writer);

      await new Promise<void>((resolve, reject) => {
        writer.on('finish', () => resolve());
        writer.on('error', (err) => reject(err));
      });

      this.downloadedInstallerPath = tempPath;
      this.updatePending = true;
      console.log(`✅ Update v${version} downloaded silently to: ${tempPath}`);
    } catch (e: any) {
      console.warn('Failed to download update silently:', e.message);
    }
  }

  public hasPendingUpdate(): boolean {
    return this.updatePending && !!this.downloadedInstallerPath && fs.existsSync(this.downloadedInstallerPath);
  }

  public applyUpdateIfPending(quitCurrentApp: boolean = false): boolean {
    if (!this.hasPendingUpdate() || !this.downloadedInstallerPath) return false;

    console.log(`🔄 Applying Desktop Agent silent update (${this.downloadedInstallerPath})...`);
    try {
      const installerPath = this.downloadedInstallerPath;
      // Wait 2 seconds for current process to exit, then run silent installer /S
      const psCmd = `Start-Sleep -Seconds 2; Start-Process -FilePath "${installerPath}" -ArgumentList "/S"`;
      const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psCmd], {
        detached: true,
        stdio: 'ignore'
      });
      child.unref();

      this.updatePending = false;
      if (quitCurrentApp && app) {
        setTimeout(() => {
          app.quit();
        }, 500);
      }
      return true;
    } catch (e) {
      console.error('Failed to trigger silent update installer:', e);
      return false;
    }
  }
}
