import { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, powerMonitor, shell } from 'electron';
import path from 'path';
import fs from 'fs';
import { OfflineQueue } from '../storage/offlineQueue';
import { SyncService } from '../api/syncService';
import { ScreenshotEngine } from '../tracking/screenshotEngine';
import { NativeTrackerSupervisor, TrackerSample } from '../tracking/activeWindow';
import { AutoUpdateManager, UpdateStatusState } from '../tracking/autoUpdater';

class AgentApplication {
  private mainWindow: BrowserWindow | null = null;
  private tray: Tray | null = null;
  private offlineQueue: OfflineQueue;
  private syncService: SyncService;
  private screenshotEngine: ScreenshotEngine;
  private tracker: NativeTrackerSupervisor;
  private autoUpdater: AutoUpdateManager;

  private isTracking = false;
  private currentUser: any = null;
  private serverUrl = 'https://monitor.improxtech.com';
  private configFilePath: string;

  private currentTask = '';
  private taskCategory = 'WORK';
  private userSettings = {
    launchAtStartup: false,
    autoStartTracking: false,
    trayNotifications: true,
    minimizeToTray: true,
    startStopShortcut: 'Ctrl+Alt+S',
    showHideShortcut: 'Ctrl+Alt+H'
  };

  private activityBuffer: any[] = [];
  private activeWindowTimer: NodeJS.Timeout | null = null;
  private screenshotTimer: NodeJS.Timeout | null = null;

  private screenshotIntervalMinutes = 10;
  private idleThresholdMinutes = 2; // 2 minutes (120s) idle threshold
  private sampleDurationSeconds = 30; // 30 seconds sample duration (2 logs per min - optimized for 500+ employees)
  private lastSample: TrackerSample | null = null;
  private lastScreenshotTime = 0;
  private sleepStartTime = 0;
  private lastTickTimestamp = Date.now();
  private isApplyingUpdate = false;
  private isQuitting = false;
  private logoutCompletedOnQuit = false;
  private pendingUpdateApplyTimer: NodeJS.Timeout | null = null;
  private updateSnoozedUntil = 0;
  private pendingAutoResume: {
    wasTracking: boolean;
    isPaused: boolean;
    currentTask: string;
    taskCategory: string;
    pauseReason: string;
    pauseComment: string;
    savedAt: number;
  } | null = null;

  constructor() {
    this.offlineQueue = new OfflineQueue();
    this.syncService = new SyncService(this.serverUrl, this.offlineQueue);
    this.screenshotEngine = new ScreenshotEngine();
    this.tracker = new NativeTrackerSupervisor(this.idleThresholdMinutes);
    this.autoUpdater = new AutoUpdateManager(
      this.serverUrl,
      (version) => this.handleUpdateReady(version),
      (state) => this.notifyUpdateStatus(state)
    );

    const userDataPath = app ? app.getPath('userData') : path.join(process.env.APPDATA || '.', 'ImproxAgent');
    if (!fs.existsSync(userDataPath)) {
      fs.mkdirSync(userDataPath, { recursive: true });
    }
    this.configFilePath = path.join(userDataPath, 'agent_config.json');

    this.loadSavedConfig();
  }

  private loadSavedConfig() {
    try {
      if (fs.existsSync(this.configFilePath)) {
        const raw = fs.readFileSync(this.configFilePath, 'utf-8');
        const data = JSON.parse(raw);
        if (data.serverUrl) {
          this.serverUrl = data.serverUrl;
          this.autoUpdater.setServerUrl(data.serverUrl);
        }
        if (data.token) {
          this.syncService.setToken(data.token);
          this.currentUser = data.user;
          this.refreshTodayAttendance();
        }
        if (data.screenshotInterval) this.screenshotIntervalMinutes = data.screenshotInterval;
        if (data.idleThreshold) {
          this.idleThresholdMinutes = data.idleThreshold;
          this.tracker.setIdleThreshold(this.idleThresholdMinutes);
        }
        if (data.userSettings && typeof data.userSettings === 'object') {
          this.userSettings = { ...this.userSettings, ...data.userSettings };
        }
        if (data.autoResumeAfterUpdate) {
          this.pendingAutoResume = data.autoResumeAfterUpdate;
          this.saveConfig();
        }
      }
    } catch (e) {}
  }

  private saveConfig(extra?: Record<string, any>) {
    try {
      const data = {
        serverUrl: this.serverUrl,
        user: this.currentUser,
        token: (this.syncService as any).token,
        screenshotInterval: this.screenshotIntervalMinutes,
        idleThreshold: this.idleThresholdMinutes,
        userSettings: this.userSettings,
        ...(extra || {})
      };
      fs.writeFileSync(this.configFilePath, JSON.stringify(data, null, 2));
    } catch (e) {}
  }

  public init() {
    const gotTheLock = app.requestSingleInstanceLock();
    if (!gotTheLock) {
      app.quit();
      return;
    }

    app.on('second-instance', () => {
      if (this.mainWindow) {
        if (this.mainWindow.isMinimized()) this.mainWindow.restore();
        this.mainWindow.show();
        this.mainWindow.focus();
      }
    });

    app.whenReady().then(() => {
      this.createTray();
      this.setupIpcHandlers();
      this.setupAutoStart();

      // Start background silent auto-update checker
      this.autoUpdater.startPeriodicChecks();

      // Require explicit employee manual action to start work unless resuming right after a silent self-update
      this.createLoginWindow();

      if (
        this.pendingAutoResume &&
        this.currentUser &&
        Date.now() - (this.pendingAutoResume.savedAt || 0) < 3 * 60 * 1000
      ) {
        const snap = this.pendingAutoResume;
        this.pendingAutoResume = null;
        this.currentTask = snap.currentTask || 'General Work';
        this.taskCategory = snap.taskCategory || 'WORK';
        if (snap.wasTracking) {
          console.log(`🔄 Restoring active tracking automatically after silent update (task: ${this.currentTask})`);
          this.startTracking();
          if (snap.isPaused) {
            this.isPaused = true;
            this.pauseReason = snap.pauseReason || 'Break';
            this.pauseComment = snap.pauseComment || '';
            this.updateTrayMenu();
          }
          this.notifyUIState();
        }
      } else {
        this.pendingAutoResume = null;
        if (this.currentUser && this.userSettings.autoStartTracking) {
          console.log('🟢 Auto-Resume Tracking enabled -> Starting tracking automatically on launch');
          this.currentTask = this.currentTask || 'General Work';
          this.taskCategory = this.taskCategory || 'WORK';
          this.startTracking();
          setTimeout(() => {
            if (this.isTracking && !this.isPaused) {
              this.sendResumeBeacon().catch(() => {});
            }
          }, 1500);
        }
      }
    });

    app.on('before-quit', async (event) => {
      if (this.pendingUpdateApplyTimer) {
        clearTimeout(this.pendingUpdateApplyTimer);
        this.pendingUpdateApplyTimer = null;
      }

      if (!this.isApplyingUpdate && this.isTracking && !this.logoutCompletedOnQuit) {
        event.preventDefault();
        this.isQuitting = true;
        this.logoutCompletedOnQuit = true;
        try {
          await Promise.race([
            this.syncService.logout(),
            new Promise((resolve) => setTimeout(resolve, 4000))
          ]);
        } catch (e) {}
        this.tracker.destroy();
        if (this.autoUpdater.hasPendingUpdate()) {
          this.autoUpdater.applyUpdateIfPending(false);
        }
        app.quit();
        return;
      }

      if (!this.isApplyingUpdate && this.autoUpdater.hasPendingUpdate()) {
        this.autoUpdater.applyUpdateIfPending(false);
      }
      this.tracker.destroy();
    });

    powerMonitor.on('shutdown', async () => {
      this.isQuitting = true;
      if (!this.isApplyingUpdate) {
        if (this.isTracking && !this.logoutCompletedOnQuit) {
          this.logoutCompletedOnQuit = true;
          await this.syncService.logout().catch(() => {});
        }
        if (this.autoUpdater.hasPendingUpdate()) {
          this.autoUpdater.applyUpdateIfPending(false);
        }
      }
    });

    powerMonitor.on('suspend', async () => {
      console.log('💤 Laptop entered sleep mode / screen turned off.');
      if (this.isTracking) {
        this.sleepStartTime = Date.now();
        this.pauseTracking('Sleep Break', 'System entered sleep / lid closed');
        this.sendPauseBeacon('Sleep Break');
      }
    });

    powerMonitor.on('lock-screen', async () => {
      console.log('🔒 Screen locked / display off.');
      if (this.isTracking && !this.sleepStartTime) {
        this.sleepStartTime = Date.now();
        this.pauseTracking('Screen Lock Break', 'Screen locked or display slept');
        this.sendPauseBeacon('Screen Lock Break');
      }
    });

    powerMonitor.on('resume', async () => {
      console.log('⏰ System woke up from sleep -> Resuming tracking.');
      await this.handleWakeOrUnlock('Laptop Sleep Break');
    });

    powerMonitor.on('unlock-screen', async () => {
      console.log('🔓 Screen unlocked -> Resuming tracking.');
      await this.handleWakeOrUnlock('Screen Lock Break');
    });
  }

  private lastSleepBreakRecordedAt = 0;

  private async handleWakeOrUnlock(reason: string) {
    if (!this.isTracking) return;

    // Atomically claim & clear sleepStartTime BEFORE any await so simultaneous resume + unlock-screen never double-credit
    const sleepStart = this.sleepStartTime;
    this.sleepStartTime = 0;
    this.lastTickTimestamp = Date.now();

    if (sleepStart > 0) {
      const durationSeconds = Math.round((Date.now() - sleepStart) / 1000);
      if (durationSeconds >= 60) {
        this.lastSleepBreakRecordedAt = Date.now();
        console.log(`☕ Crediting ${durationSeconds}s ${reason} on wake/unlock.`);
        await this.recordBreakTime(durationSeconds, reason, new Date(sleepStart));
      }
    }

    // Only auto-resume if paused by sleep/lock (keep explicit manual Lunch/Tea break paused if user clicked it before locking)
    const isAutoSleepPause =
      this.pauseReason.includes('Sleep') ||
      this.pauseReason.includes('Screen Lock');
    if (this.isPaused && isAutoSleepPause) {
      this.resumeTracking();
    }
    await this.refreshTodayAttendance();
  }

  private showAndFocusWindow() {
    if (!this.mainWindow) {
      this.createLoginWindow();
    } else {
      this.mainWindow.show();
      if (this.mainWindow.isMinimized()) this.mainWindow.restore();
      this.mainWindow.focus();
      this.mainWindow.setAlwaysOnTop(true);
      setTimeout(() => {
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
          this.mainWindow.setAlwaysOnTop(false);
        }
      }, 500);
    }
  }

  private createLoginWindow() {
    if (this.mainWindow) {
      this.showAndFocusWindow();
      return;
    }

    this.mainWindow = new BrowserWindow({
      width: 980,
      height: 700,
      frame: true,
      show: true,
      skipTaskbar: false,
      resizable: true,
      minWidth: 880,
      minHeight: 600,
      backgroundColor: '#ffffff',
      title: 'improX Pro — Enterprise Work Tracker',
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false
      }
    });

    this.mainWindow.setMenu(null);
    this.mainWindow.setMenuBarVisibility(false);
    this.mainWindow.setSkipTaskbar(false);

    const possiblePaths = [
      path.join(__dirname, '../ui/login.html'),
      path.join(__dirname, '../../src/ui/login.html'),
      path.join(app.getAppPath(), 'dist/ui/login.html'),
      path.join(app.getAppPath(), 'src/ui/login.html')
    ];

    let loaded = false;
    for (const p of possiblePaths) {
      if (fs.existsSync(p)) {
        this.mainWindow.loadFile(p);
        loaded = true;
        break;
      }
    }

    if (!loaded) {
      this.mainWindow.loadFile(path.join(__dirname, '../ui/login.html'));
    }

    this.mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
      console.log(`[RENDERER CONSOLE] (${line}): ${message}`);
    });

    this.mainWindow.once('ready-to-show', () => {
      if (this.mainWindow) {
        this.mainWindow.show();
        this.mainWindow.focus();
        this.notifyUIState();
      }
    });

    this.mainWindow.webContents.on('did-finish-load', () => {
      this.notifyUIState();
    });

    this.mainWindow.on('close', (event) => {
      if (!this.isQuitting && !this.isApplyingUpdate && this.userSettings.minimizeToTray !== false) {
        event.preventDefault();
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
          this.mainWindow.hide();
        }
      }
    });

    this.mainWindow.on('closed', () => {
      this.mainWindow = null;
    });
  }

  private createTray() {
    const iconFile = process.platform === 'darwin' ? 'assets/icon.png' : 'assets/icon.ico';
    const iconCandidates = [
      path.join(__dirname, `../${iconFile}`),
      path.join(__dirname, `../../${iconFile}`),
      path.join(process.resourcesPath || '.', iconFile),
      path.join(app ? app.getAppPath() : '.', iconFile)
    ];

    let iconPath = '';
    for (const p of iconCandidates) {
      if (fs.existsSync(p)) {
        iconPath = p;
        break;
      }
    }

    let icon = iconPath
      ? nativeImage.createFromPath(iconPath)
      : nativeImage.createFromBuffer(
          Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAA7SURBVDhPY/wPBAxUAIwMDAwM/4GYgUr8n4GB4T+yHA4DqBrQ5fAYQNWALofHAKoGdDk8BlA1oMvhMQAAj4sN6K7bL5gAAAAASUVORK5CYII=',
            'base64'
          )
        );
    if (process.platform === 'darwin' && !icon.isEmpty()) {
      icon = icon.resize({ width: 18, height: 18 });
    }

    this.tray = new Tray(icon);
    const appVer = app ? app.getVersion() : '1.0.10';
    this.tray.setToolTip(`Improx Monitoring Agent v${appVer}`);
    this.updateTrayMenu();

    this.tray.on('click', () => {
      this.showAndFocusWindow();
    });

    this.tray.on('double-click', () => {
      this.showAndFocusWindow();
    });
  }

  private updateTrayMenu() {
    if (!this.tray) return;

    const employeeName = this.currentUser ? this.currentUser.name : 'Not Logged In';
    const canPause = this.isTracking && !this.isPaused;
    const statusText = !this.currentUser
      ? 'Offline'
      : !this.isTracking
      ? 'Standby'
      : this.isPaused
      ? `🟡 On Break (${this.pauseReason || 'Break'})`
      : this.lastSample?.isIdle
      ? '🟡 Away (Break / Idle)'
      : '🟢 Tracking (Active)';

    const appVer = app ? app.getVersion() : '1.0.10';
    const contextMenu = Menu.buildFromTemplate([
      { label: `Improx Monitoring v${appVer}`, enabled: false },
      { label: 'Employee: ' + employeeName, enabled: false },
      { label: 'Status: ' + statusText, enabled: false },
      { type: 'separator' },
      {
        label: 'Open Agent Dashboard',
        click: () => this.createLoginWindow()
      },
      {
        label: canPause ? 'Pause Tracking' : (this.isTracking ? 'Resume Tracking' : 'Start Tracking'),
        enabled: !!this.currentUser,
        click: () => {
          if (canPause) {
            this.pauseTracking('Break');
          } else if (!this.isTracking) {
            this.currentTask = this.currentTask || 'General Work';
            this.taskCategory = this.taskCategory || 'WORK';
            this.startTracking();
            this.sendResumeBeacon().catch(() => {});
          } else {
            this.resumeTracking();
          }
        }
      },
      { type: 'separator' },
      {
        label: 'Logout',
        enabled: !!this.currentUser,
        click: async () => {
          await this.logout();
        }
      },
      {
        label: 'Clock Out & Exit',
        click: async () => {
          this.isQuitting = true;
          this.logoutCompletedOnQuit = true;
          this.isTracking = false;
          if (this.activeWindowTimer) clearInterval(this.activeWindowTimer);
          if (this.screenshotTimer) clearInterval(this.screenshotTimer);
          await this.syncService.clockOut().catch(() => {});
          app.quit();
        }
      }
    ]);

    this.tray.setContextMenu(contextMenu);
  }

  private setupAutoStart() {
    try {
      app.setLoginItemSettings({
        openAtLogin: !!this.userSettings.launchAtStartup
      });
    } catch (e) {}
  }

  private isPaused = false;
  private pauseReason = '';
  private pauseComment = '';
  private pauseStartedAt = 0;
  private totalActiveSeconds = 0;
  private totalIdleSeconds = 0;
  private weeklyPriorActiveSeconds = 0;

  public pauseTracking(reason: string, comment?: string) {
    const nextReason = reason || 'Break';
    if (!this.isPaused || this.pauseReason !== nextReason || !this.pauseStartedAt) {
      this.pauseStartedAt = Date.now();
    }
    this.isPaused = true;
    this.pauseReason = nextReason;
    this.pauseComment = comment || '';
    this.updateTrayMenu();
    this.notifyUIState();
    console.log(`🟡 Tracking paused: ${this.pauseReason} (${this.pauseComment})`);
    
    // Immediately send pause beacon to backend so dashboard updates immediately
    this.sendPauseBeacon(this.pauseReason).catch((err) => {
      console.warn('Failed to send pause beacon:', err);
    });

    // Apply mandatory updates immediately during breaks; optional updates wait for user confirmation or exit
    if (this.autoUpdater.hasPendingUpdate() && this.autoUpdater.getStatus().mandatory) {
      console.log('⏸️ Mandatory update ready during break. Applying background auto-update now...');
      this.applyPendingUpdateAndRestart('manual-pause');
    }
  }

  private notifyUpdateStatus(state: UpdateStatusState) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('update-status-changed', state);
    }
  }

  private handleUpdateReady(version: string) {
    if (this.isApplyingUpdate || !this.autoUpdater.hasPendingUpdate()) return;

    const status = this.autoUpdater.getStatus();
    if (!status.mandatory) {
      console.log(`📢 Update v${version} ready. Waiting for user confirmation via Update Popup or app exit.`);
      return;
    }

    if (this.updateSnoozedUntil > Date.now()) {
      console.log(`⏸️ Mandatory update v${version} ready, snoozed briefly.`);
      return;
    }

    // Mandatory updates apply immediately if user is in standby, paused, or idle; otherwise schedule within 45s
    if (!this.isTracking || this.isPaused || this.lastSample?.isIdle) {
      console.log(`🚀 Mandatory update v${version} ready (idle/paused/standby). Restarting silently to install...`);
      this.applyPendingUpdateAndRestart('idle-or-standby');
      return;
    }

    if (!this.pendingUpdateApplyTimer) {
      console.log(`🚀 Mandatory update v${version} ready. Scheduling auto-install restart in 45s...`);
      this.pendingUpdateApplyTimer = setTimeout(() => {
        this.pendingUpdateApplyTimer = null;
        this.applyPendingUpdateAndRestart('auto-scheduled');
      }, 45000);
    }
  }

  private applyPendingUpdateAndRestart(triggerReason: string): boolean {
    if (this.isApplyingUpdate || !this.autoUpdater.hasPendingUpdate()) return false;
    this.isApplyingUpdate = true;
    this.isQuitting = true;

    if (this.pendingUpdateApplyTimer) {
      clearTimeout(this.pendingUpdateApplyTimer);
      this.pendingUpdateApplyTimer = null;
    }

    console.log(`🔄 Preparing seamless update restart (trigger: ${triggerReason})...`);

    if (this.activeWindowTimer) clearInterval(this.activeWindowTimer);
    if (this.screenshotTimer) clearInterval(this.screenshotTimer);
    this.activeWindowTimer = null;
    this.screenshotTimer = null;

    // Save short-lived resume snapshot so tracking continues automatically once updated exe relaunches
    this.saveConfig({
      autoResumeAfterUpdate: {
        wasTracking: this.isTracking,
        isPaused: this.isPaused,
        currentTask: this.currentTask,
        taskCategory: this.taskCategory,
        pauseReason: this.pauseReason,
        pauseComment: this.pauseComment,
        savedAt: Date.now()
      }
    });

    this.tracker.destroy();

    const started = this.autoUpdater.applyUpdateIfPending(true);
    if (!started) {
      this.isApplyingUpdate = false;
      this.isQuitting = false;
      this.saveConfig();
    }
    return started;
  }

  public resumeTracking(notifyServer: boolean = true) {
    this.isPaused = false;
    this.pauseReason = '';
    this.pauseComment = '';
    this.pauseStartedAt = 0;
    this.lastTickTimestamp = Date.now();
    this.updateTrayMenu();
    this.notifyUIState();
    if (notifyServer) {
      this.sendResumeBeacon().catch(() => {});
    }
    console.log('🟢 Tracking resumed');
  }

  private async sendResumeBeacon() {
    if (!this.syncService) return;
    try {
      const res = await this.syncService.sendActivityBatch(
        [],
        0,
        0,
        'ONLINE',
        false,
        '',
        '',
        this.currentTask
      );
      if (res?.success) {
        if (typeof res.totalActiveSeconds === 'number') this.totalActiveSeconds = res.totalActiveSeconds;
        if (typeof res.combinedBreakSeconds === 'number') {
          this.totalIdleSeconds = res.combinedBreakSeconds;
        } else if (typeof res.totalIdleSeconds === 'number') {
          this.totalIdleSeconds = res.totalIdleSeconds;
        }
        if (res.latestVersion) {
          this.autoUpdater.notifyServerVersion(res.latestVersion, res.minRequiredVersion);
        }
        this.notifyUIState();
      }
    } catch (e) {}
  }

  private formatSeconds(sec: number): string {
    const hrs = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    return `${hrs}h ${mins}m`;
  }

  public async recordBreakTime(durationSeconds: number, reason: string, occurredAt: Date) {
    if (durationSeconds <= 0) return;
    console.log(`☕ Recording ${durationSeconds}s break for: ${reason}`);

    // Distinct timestamp (+1000ms) so deduplication never clashes with pre-sleep samples
    const recordedTimestamp = new Date(occurredAt.getTime() + 1000);

    const breakItem = {
      appName: 'Break',
      processName: 'System Sleep / Lock',
      windowTitle: reason,
      domain: null,
      url: null,
      taskName: this.currentTask || 'Break',
      category: 'IDLE',
      durationSeconds,
      mouseClicks: 0,
      keystrokes: 0,
      isIdle: true,
      recordedAt: recordedTimestamp.toISOString()
    };

    try {
      const res = await this.syncService.sendActivityBatch(
        [breakItem],
        0,
        0,
        this.isPaused ? 'PAUSED' : 'ONLINE',
        this.isPaused,
        this.pauseReason,
        this.pauseComment,
        this.currentTask
      );
      if (res && res.success) {
        if (typeof res.totalActiveSeconds === 'number') this.totalActiveSeconds = res.totalActiveSeconds;
        if (typeof res.totalIdleSeconds === 'number') this.totalIdleSeconds = res.totalIdleSeconds;
      }
    } catch (e) {
      await this.offlineQueue.enqueueActivity(breakItem).catch(() => {});
    }

    this.updateTrayMenu();
    this.notifyUIState();
  }

  private async sendPauseBeacon(reason: string) {
    if (!this.syncService) return;
    try {
      await this.syncService.sendActivityBatch(
        [],
        0,
        0,
        'PAUSED',
        true,
        reason,
        reason,
        this.currentTask
      );
    } catch (e) {}
  }

  public async refreshTodayAttendance() {
    try {
      const att = await this.syncService.getMyAttendanceToday();
      if (att) {
        this.totalActiveSeconds = att.totalActiveSeconds;
        this.totalIdleSeconds = att.totalIdleSeconds;
        this.weeklyPriorActiveSeconds = Math.max(0, (att.weeklyActiveSeconds || 0) - att.totalActiveSeconds);
        this.notifyUIState();
      }
    } catch (e) {}
  }

  private getActivityRatioPercent(): number {
    const total = this.totalActiveSeconds + this.totalIdleSeconds;
    if (total <= 0) return 100;
    return Math.min(100, Math.max(0, Math.round((this.totalActiveSeconds / total) * 100)));
  }

  private notifyUIState() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const weeklyTotalSeconds = this.weeklyPriorActiveSeconds + this.totalActiveSeconds;
      this.mainWindow.webContents.send('agent-state-changed', {
        isTracking: this.isTracking,
        isPaused: this.isPaused,
        isIdle: !!this.lastSample?.isIdle,
        currentTask: this.currentTask,
        taskCategory: this.taskCategory,
        pauseReason: this.pauseReason,
        pauseComment: this.pauseComment,
        pauseStartedAt: this.pauseStartedAt,
        user: this.currentUser,
        serverUrl: this.serverUrl,
        totalActiveSeconds: this.totalActiveSeconds,
        totalIdleSeconds: this.totalIdleSeconds,
        weeklyActiveSeconds: weeklyTotalSeconds,
        activityPercent: this.getActivityRatioPercent(),
        activeHoursFormatted: this.formatSeconds(this.totalActiveSeconds),
        idleHoursFormatted: this.formatSeconds(this.totalIdleSeconds),
        weeklyHoursFormatted: this.formatSeconds(weeklyTotalSeconds),
        appVersion: app ? app.getVersion() : '1.0.10',
        userSettings: this.userSettings
      });
    }
  }

  private setupIpcHandlers() {
    ipcMain.on('window-minimize', () => {
      if (this.mainWindow) this.mainWindow.minimize();
    });

    ipcMain.on('window-close', () => {
      if (this.mainWindow) this.mainWindow.hide();
    });

    ipcMain.handle('clock-out-agent', async () => {
      this.isQuitting = true;
      this.logoutCompletedOnQuit = true;
      this.isTracking = false;
      this.isPaused = false;
      this.pauseStartedAt = 0;
      if (this.activeWindowTimer) clearInterval(this.activeWindowTimer);
      if (this.screenshotTimer) clearInterval(this.screenshotTimer);
      await this.syncService.clockOut().catch(() => {});
      this.currentUser = null;
      this.syncService.setToken('');
      this.saveConfig();
      this.updateTrayMenu();
      app.quit();
      return { success: true };
    });

    ipcMain.handle('get-my-screenshots', async (evt, date) => {
      return await this.syncService.getMyScreenshots(date);
    });

    ipcMain.handle('capture-screenshot-now', async () => {
      try {
        console.log('📸 Manual screenshot capture requested by employee');
        await this.performScreenshotCapture();
        const istDate = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().split('T')[0];
        const shots = await this.syncService.getMyScreenshots(istDate);
        return { success: true, screenshots: shots };
      } catch (e: any) {
        return { success: false, message: e.message };
      }
    });

    ipcMain.handle('get-my-analytics', async (evt, date) => {
      return await this.syncService.getMyAnalytics(date);
    });

    ipcMain.handle('get-my-timeline', async (evt, date) => {
      return await this.syncService.getMyTimeline(date);
    });

    ipcMain.handle('get-my-reports', async (evt, date) => {
      return await this.syncService.getMyDetailedReports(date);
    });

    ipcMain.handle('get-agent-state', () => {
      const weeklyTotalSeconds = this.weeklyPriorActiveSeconds + this.totalActiveSeconds;
      return {
        isTracking: this.isTracking,
        isPaused: this.isPaused,
        currentTask: this.currentTask,
        taskCategory: this.taskCategory,
        pauseReason: this.pauseReason,
        pauseComment: this.pauseComment,
        pauseStartedAt: this.pauseStartedAt,
        user: this.currentUser,
        serverUrl: this.serverUrl,
        totalActiveSeconds: this.totalActiveSeconds,
        totalIdleSeconds: this.totalIdleSeconds,
        weeklyActiveSeconds: weeklyTotalSeconds,
        activityPercent: this.getActivityRatioPercent(),
        activeHoursFormatted: this.formatSeconds(this.totalActiveSeconds),
        idleHoursFormatted: this.formatSeconds(this.totalIdleSeconds),
        weeklyHoursFormatted: this.formatSeconds(weeklyTotalSeconds),
        appVersion: app ? app.getVersion() : '1.0.10',
        userSettings: this.userSettings,
        teamSettings: {
          screenshotsPerHour: Math.round(60 / this.screenshotIntervalMinutes),
          screenshotIntervalMinutes: this.screenshotIntervalMinutes,
          autoPauseMinutes: this.idleThresholdMinutes,
          allowOfflineTime: true,
          trackDomains: true
        }
      };
    });

    ipcMain.handle('start-task', async (event, { taskName, category }) => {
      this.currentTask = (taskName || 'General Work').trim();
      this.taskCategory = category || 'WORK';
      this.isPaused = false;
      this.pauseReason = '';
      this.pauseComment = '';
      this.pauseStartedAt = 0;
      if (!this.isTracking) {
        this.startTracking();
      } else {
        this.resumeTracking(false);
      }
      this.notifyUIState();

      // Send 0-second live status/clock-in ping so Live Monitor shows ONLINE + task immediately without adding +30s
      try {
        await this.sendResumeBeacon();
      } catch (err) {
        console.warn('Immediate status ping on start-task error:', err);
      }

      // Trigger instant screenshot 2 seconds after starting work/task (if not captured recently)
      setTimeout(() => {
        if (this.isTracking && !this.isPaused) {
          const now = Date.now();
          if (now - this.lastScreenshotTime > 15000) {
            this.performScreenshotCapture();
          }
        }
      }, 2000);

      return { success: true, isTracking: true, currentTask: this.currentTask };
    });

    ipcMain.handle('set-task-category', async (event, { category, taskName }) => {
      this.taskCategory = category || 'WORK';
      if (taskName) {
        this.currentTask = taskName.trim();
      }
      if (this.isPaused && (category === 'WORK' || category === 'COMMUNICATION')) {
        this.resumeTracking();
      }
      this.updateTrayMenu();
      this.notifyUIState();

      if (this.isTracking && !this.isPaused) {
        try {
          await this.sendResumeBeacon();
        } catch (err) {
          console.warn('Immediate status ping on set-task-category error:', err);
        }
      }
      return { success: true, category: this.taskCategory, isPaused: this.isPaused };
    });

    ipcMain.handle('stop-task', (event, { reason, comment } = {}) => {
      const selectedReason = reason || 'Break';
      this.pauseTracking(selectedReason, comment || '');
      return { success: true, isPaused: true };
    });

    ipcMain.handle('save-settings', (event, settings) => {
      this.userSettings = { ...this.userSettings, ...settings };
      if (this.userSettings.launchAtStartup !== undefined) {
        try {
          app.setLoginItemSettings({ openAtLogin: !!this.userSettings.launchAtStartup });
        } catch (e) {}
      }
      this.saveConfig();
      this.notifyUIState();
      return { success: true };
    });

    ipcMain.handle('get-update-status', () => {
      return this.autoUpdater.getStatus();
    });

    ipcMain.handle('check-for-updates', async () => {
      await this.autoUpdater.checkForUpdates(true);
      return this.autoUpdater.getStatus();
    });

    ipcMain.handle('install-pending-update', async () => {
      if (this.autoUpdater.hasPendingUpdate()) {
        this.applyPendingUpdateAndRestart('user-clicked-update');
        return { started: true, status: this.autoUpdater.getStatus() };
      }
      const downloaded = await this.autoUpdater.checkForUpdates(true);
      if (downloaded && this.autoUpdater.hasPendingUpdate()) {
        this.applyPendingUpdateAndRestart('user-clicked-update');
        return { started: true, status: this.autoUpdater.getStatus() };
      }
      return { started: false, status: this.autoUpdater.getStatus() };
    });

    ipcMain.handle('snooze-update', () => {
      this.updateSnoozedUntil = Date.now() + 30 * 60 * 1000;
      if (this.pendingUpdateApplyTimer) {
        clearTimeout(this.pendingUpdateApplyTimer);
        this.pendingUpdateApplyTimer = null;
      }
      return { success: true };
    });

    ipcMain.handle('pause-agent', (event, { reason, comment }) => {
      this.pauseTracking(reason || 'Break', comment || '');
      return { success: true, isPaused: true };
    });

    ipcMain.handle('resume-agent', async () => {
      if (this.taskCategory === 'IDLE') {
        this.taskCategory = 'WORK';
      }
      this.resumeTracking();
      if (this.isTracking) {
        try {
          await this.pollAndSyncSample();
        } catch (err) {}
      }
      return { success: true, isPaused: false };
    });

    ipcMain.handle('agent-login', async (event, { serverUrl, email, password }) => {
      console.log('>>> ipcMain received agent-login for:', email, 'server:', serverUrl);
      try {
        this.serverUrl = serverUrl;
        this.syncService.setServerUrl(serverUrl);
        this.autoUpdater.setServerUrl(serverUrl);
        this.autoUpdater.checkForUpdates();
        const data = await this.syncService.login(email, password);
        console.log('>>> syncService.login succeeded for user:', data.user?.name);

        this.currentUser = data.user;
        if (data.settings?.screenshotInterval) {
          this.screenshotIntervalMinutes = data.settings.screenshotInterval;
        }
        if (data.settings?.idleThreshold) {
          this.idleThresholdMinutes = data.settings.idleThreshold;
          this.tracker.setIdleThreshold(this.idleThresholdMinutes);
        }

        this.saveConfig();
        await this.refreshTodayAttendance();
        if (this.userSettings.autoStartTracking) {
          this.currentTask = this.currentTask || 'General Work';
          this.taskCategory = this.taskCategory || 'WORK';
          this.startTracking();
          setTimeout(() => {
            if (this.isTracking && !this.isPaused) {
              this.sendResumeBeacon().catch(() => {});
            }
          }, 1000);
        }
        this.notifyUIState();
        return {
          success: true,
          user: data.user,
          isTracking: this.isTracking,
          currentTask: this.currentTask,
          userSettings: this.userSettings
        };
      } catch (err: any) {
        console.error('Agent login error:', err.response?.data || err.message);
        return { success: false, message: err.response?.data?.message || err.message || 'Login failed' };
      }
    });
  }

  public async pollAndSyncSample() {
    if (!this.isTracking) return;
    const now = Date.now();
    const elapsedSinceLastTick = now - this.lastTickTimestamp;
    this.lastTickTimestamp = now;

    // Detect if system slept or froze between ticks (>90s gap, e.g. laptop closed)
    // Skip if wake/unlock handler already credited the sleep break within the last 60s
    const recentlyHandledWake = (now - this.lastSleepBreakRecordedAt) < 60000;
    if (elapsedSinceLastTick > (this.sampleDurationSeconds * 1000 + 70000) && !this.isPaused && !recentlyHandledWake) {
      const sleepGapSeconds = Math.round((elapsedSinceLastTick - this.sampleDurationSeconds * 1000) / 1000);
      if (sleepGapSeconds >= 60) {
        const gapStartTime = new Date(now - elapsedSinceLastTick);
        this.lastSleepBreakRecordedAt = Date.now();
        console.log(`⏳ Detected ${sleepGapSeconds}s gap between ticks (laptop was asleep). Crediting as break.`);
        await this.recordBreakTime(sleepGapSeconds, 'Laptop Sleep / Inactive Break', gapStartTime);
        this.lastTickTimestamp = Date.now();
        return;
      }
    }

    const sample = await this.tracker.getSample();
    this.lastSample = sample;

    // AUTO-RESUME IF ACTIVE USER INPUT DETECTED:
    // Only auto-resume if tracking was paused automatically by Screen Lock or Laptop Sleep!
    // Never auto-resume manual breaks (Lunch, Coffee, Offline meeting, etc.)!
    const isAutoSleepPause =
      this.pauseReason.includes('Screen Lock') ||
      this.pauseReason.includes('Sleep') ||
      this.pauseReason.includes('Auto Away');

    if ((sample.clicks > 0 || sample.keys > 0) && this.isPaused && isAutoSleepPause) {
      console.log('🟢 Active user input detected after screen unlock -> Auto-resuming tracking!');
      this.resumeTracking();
    }

    const lowerTask = (this.currentTask || '').toLowerCase();
    const isMeetingOrProductiveTask =
      this.taskCategory === 'COMMUNICATION' ||
      lowerTask.includes('meeting') ||
      lowerTask.includes('call') ||
      lowerTask.includes('discussion') ||
      lowerTask.includes('client') ||
      lowerTask.includes('paperwork');

    const hasInput = sample.clicks > 0 || sample.keys > 0;
    // If employee has input or is in meeting, it is NEVER idle
    const effectiveIdle = this.isPaused ? true : (hasInput || isMeetingOrProductiveTask ? false : sample.isIdle);

    const logItem = {
      appName: this.isPaused ? 'Break' : sample.appName,
      processName: this.isPaused ? 'Break' : sample.processName,
      windowTitle: this.isPaused ? (this.pauseReason || 'Break') : sample.windowTitle,
      domain: this.isPaused ? null : sample.domain,
      url: null,
      taskName: this.isPaused ? (this.pauseReason || 'Break') : this.currentTask,
      category: this.isPaused ? 'IDLE' : this.taskCategory,
      durationSeconds: this.sampleDurationSeconds,
      mouseClicks: this.isPaused ? 0 : sample.clicks,
      keystrokes: this.isPaused ? 0 : sample.keys,
      isIdle: effectiveIdle,
      recordedAt: new Date().toISOString()
    };

    const clicksPerMin = this.isPaused ? 0 : Math.round((sample.clicks / this.sampleDurationSeconds) * 60);
    const keysPerMin = this.isPaused ? 0 : Math.round((sample.keys / this.sampleDurationSeconds) * 60);
    const currentStatus = this.isPaused ? 'PAUSED' : (effectiveIdle ? 'IDLE' : 'ONLINE');

    console.log(`📡 [30s Telemetry] Task: ${logItem.taskName} | App: ${logItem.appName} | Clicks: ${logItem.mouseClicks} | Keys: ${logItem.keystrokes} | Status: ${currentStatus}`);

    const res = await this.syncService.sendActivityBatch(
      [logItem],
      clicksPerMin,
      keysPerMin,
      currentStatus,
      this.isPaused,
      this.pauseReason,
      this.pauseComment,
      this.currentTask
    );

    if (res.success) {
      if (typeof res.totalActiveSeconds === 'number') this.totalActiveSeconds = res.totalActiveSeconds;
      if (typeof res.combinedBreakSeconds === 'number') {
        this.totalIdleSeconds = res.combinedBreakSeconds;
      } else if (typeof res.totalIdleSeconds === 'number') {
        this.totalIdleSeconds = res.totalIdleSeconds;
      }
      if (res.latestVersion) {
        this.autoUpdater.notifyServerVersion(res.latestVersion, res.minRequiredVersion);
      }
    }

    this.updateTrayMenu();
    this.notifyUIState();
  }

  public startTracking() {
    if (this.isTracking) return;
    this.isTracking = true;
    this.isPaused = false;
    this.updateTrayMenu();
    this.notifyUIState();
    console.log('🟢 Tracking started for:', this.currentUser?.name, 'on task:', this.currentTask);

    this.lastTickTimestamp = Date.now();
    // 1. Poll Native Tracker every 20 seconds
    this.activeWindowTimer = setInterval(async () => {
      await this.pollAndSyncSample();
    }, this.sampleDurationSeconds * 1000);

    // 2. Screenshot Capture Interval (Every 10 minutes)
    const msInterval = this.screenshotIntervalMinutes * 60 * 1000;
    if (this.screenshotTimer) clearInterval(this.screenshotTimer);
    this.screenshotTimer = setInterval(async () => {
      await this.performScreenshotCapture();
    }, msInterval);
  }

  private async performScreenshotCapture() {
    if (this.isPaused) {
      console.log('⏸️ Tracking is paused. Skipping screenshot capture.');
      return;
    }
    const now = Date.now();
    if (now - this.lastScreenshotTime < 10000) {
      console.log('⏸️ Skipping duplicate screenshot capture (captured <10s ago).');
      return;
    }
    this.lastScreenshotTime = now;
    try {
      console.log('📸 Taking screen capture...');
      const screens = await this.screenshotEngine.captureAllScreens();
      const sample = this.lastSample || await this.tracker.getSample();

      for (const screen of screens) {
        console.log('📤 Uploading screenshot:', screen.filePath);
        const uploaded = await this.syncService.uploadScreenshot(screen.filePath, {
          displayIndex: screen.displayIndex,
          appName: sample.appName,
          windowTitle: sample.windowTitle,
          taskName: this.currentTask,
          isIdle: sample.isIdle,
          takenAt: screen.takenAt
        });
        // Keep temp file when queued offline so flushOfflineQueue() can retry upload on reconnect
        if (uploaded) {
          this.screenshotEngine.cleanupTempFile(screen.filePath);
        }
      }
    } catch (e) {
      console.warn('Screenshot capture routine error:', e);
    }
  }

  public stopTracking() {
    this.isTracking = false;
    if (this.activeWindowTimer) clearInterval(this.activeWindowTimer);
    if (this.screenshotTimer) clearInterval(this.screenshotTimer);
    this.updateTrayMenu();
  }

  public async logout() {
    this.stopTracking();
    await this.syncService.logout();
    this.currentUser = null;
    this.syncService.setToken('');
    this.saveConfig();
    this.updateTrayMenu();
    this.createLoginWindow();
  }
}

const agent = new AgentApplication();
agent.init();