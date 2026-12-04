import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { prisma } from '../config/prisma';
import { resolveAppInfo } from '../config/appCategories';
import { socketService } from '../services/socketService';
import { config } from '../config/environment';
import { getCompanyTodayString, getDayBounds, getShiftDateString, getShiftDayBounds, sanitizeAttendanceTimes } from '../utils/timeZone';
import path from 'path';

export interface ActivityBatchItem {
  appName: string;
  processName?: string;
  windowTitle?: string;
  domain?: string;
  url?: string;
  taskName?: string;
  comment?: string;
  category?: 'WORK' | 'BROWSING' | 'COMMUNICATION' | 'ENTERTAINMENT' | 'IDLE' | 'OTHER';
  durationSeconds: number;
  mouseClicks: number;
  keystrokes: number;
  isIdle: boolean;
  recordedAt: string;
}

export async function uploadActivityBatch(req: AuthenticatedRequest, res: Response) {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const {
      activities,
      currentStatus,
      isPaused,
      pauseReason,
      pauseComment,
      taskName,
      clicksPerMinute,
      keysPerMinute,
      isCatchUp
    } = req.body as {
      activities: ActivityBatchItem[];
      currentStatus?: 'ONLINE' | 'IDLE' | 'PAUSED';
      isPaused?: boolean;
      pauseReason?: string;
      pauseComment?: string;
      taskName?: string;
      clicksPerMinute?: number;
      keysPerMinute?: number;
      isCatchUp?: boolean;
    };

    const now = new Date();
    const userRecord = await prisma.user.findUnique({
      where: { id: userId },
      select: { lastActiveAt: true, shift: true }
    });
    const userShift = userRecord?.shift || null;

    if (!activities || !Array.isArray(activities) || activities.length === 0) {
      if (isPaused || currentStatus) {
        const userStatus = isPaused ? 'PAUSED' : (currentStatus || 'ONLINE');
        const trimmedTask = typeof taskName === 'string' && taskName.trim() ? taskName.trim() : null;

        await prisma.user.update({
          where: { id: userId },
          data: {
            status: userStatus,
            pauseReason: isPaused ? (pauseReason || 'Break') : null,
            pauseComment: isPaused ? (pauseComment || null) : null,
            ...(trimmedTask && userStatus !== 'PAUSED' ? { currentTask: trimmedTask } : {}),
            lastActiveAt: now
          }
        });

        const todayStr = getShiftDateString(now, userShift);
        let latestAtt = await prisma.attendance.findUnique({
          where: { userId_date: { userId, date: todayStr } }
        });

        // On initial START WORK / resume status ping (0s elapsed), register Clock In with 0 active seconds
        if (!isPaused && userStatus === 'ONLINE') {
          if (!latestAtt) {
            latestAtt = await prisma.attendance.upsert({
              where: { userId_date: { userId, date: todayStr } },
              create: {
                userId,
                date: todayStr,
                clockInAt: now,
                clockOutAt: null,
                totalActiveSeconds: 0,
                totalIdleSeconds: 0,
                manualPauseSeconds: 0,
                totalWorkSeconds: 0,
                status: 'PRESENT',
                pauseReason: null
              },
              update: {}
            });
          } else if (latestAtt.clockOutAt !== null) {
            latestAtt = await prisma.attendance.update({
              where: { id: latestAtt.id },
              data: { clockOutAt: null, pauseReason: null }
            });
          }
        }

        socketService.broadcastLiveActivity(userId, {
          status: userStatus,
          pauseReason: isPaused ? (pauseReason || 'Break') : null,
          pauseComment: isPaused ? (pauseComment || null) : null,
          ...(trimmedTask && userStatus !== 'PAUSED' ? { currentTask: trimmedTask } : {}),
          lastActiveAt: now
        });

        const sanitized = latestAtt
          ? sanitizeAttendanceTimes(latestAtt, now, userShift)
          : { totalActiveSeconds: 0, totalIdleSeconds: 0, manualPauseSeconds: 0, combinedBreakSeconds: 0, totalWorkSeconds: 0 };

        return res.status(200).json({
          success: true,
          message: 'Status updated',
          totalActiveSeconds: sanitized.totalActiveSeconds,
          totalIdleSeconds: sanitized.totalIdleSeconds,
          manualPauseSeconds: sanitized.manualPauseSeconds,
          combinedBreakSeconds: sanitized.combinedBreakSeconds,
          totalWorkSeconds: sanitized.totalWorkSeconds,
          latestVersion: '1.0.10',
          minRequiredVersion: process.env.MIN_AGENT_VERSION || '1.0.0',
          updateUrl: '/updates/latest.yml'
        });
      }
      return res.status(400).json({ success: false, message: 'Invalid or empty activity batch' });
    }

    const todayCompany = getShiftDateString(now, userShift);

    // Deduplicate incoming activity batch against existing logs in database
    const timestamps = activities
      .map(item => item.recordedAt ? new Date(item.recordedAt) : null)
      .filter((d): d is Date => d !== null && !isNaN(d.getTime()));

    let filteredActivities = activities;
    let existingBreakLogs: Array<{ recordedAt: Date; durationSeconds: number }> = [];

    if (timestamps.length > 0) {
      const minTime = new Date(Math.min(...timestamps.map(d => d.getTime())));
      const maxTime = new Date(Math.max(...timestamps.map(d => d.getTime())));
      const breakSearchStart = new Date(minTime.getTime() - 12 * 60 * 60 * 1000);

      const [existingLogs, recentBreaks] = await Promise.all([
        prisma.activityLog.findMany({
          where: {
            userId,
            recordedAt: {
              gte: minTime,
              lte: maxTime
            }
          },
          select: { recordedAt: true }
        }),
        prisma.activityLog.findMany({
          where: {
            userId,
            recordedAt: {
              gte: breakSearchStart,
              lte: new Date(maxTime.getTime() + 60000)
            },
            durationSeconds: { gt: 60 },
            OR: [
              { isIdle: true },
              { appName: 'Break' }
            ]
          },
          select: { recordedAt: true, durationSeconds: true }
        })
      ]);

      existingBreakLogs = recentBreaks;

      const existingSet = new Set(existingLogs.map(l => l.recordedAt.getTime()));
      const seenInBatch = new Set<number>();
      const seenBreakWindows: Array<{ start: number; end: number }> = recentBreaks.map(b => ({
        start: b.recordedAt.getTime(),
        end: b.recordedAt.getTime() + (b.durationSeconds || 0) * 1000
      }));

      filteredActivities = activities.filter(item => {
        if (!item.recordedAt) return true;
        const timeMs = new Date(item.recordedAt).getTime();
        if (isNaN(timeMs)) return true;

        const dur = item.durationSeconds || 30;
        const isLargeBreak = (item.appName === 'Break' || item.category === 'IDLE' || !!item.isIdle) && dur > 60;

        if (isLargeBreak) {
          const itemEnd = timeMs + dur * 1000;
          // Reject duplicate/overlapping break records (e.g. resume + unlock-screen or offline retry)
          const overlapsExisting = seenBreakWindows.some(w => {
            if (Math.abs(w.start - timeMs) <= 60000) return true;
            const overlapMs = Math.min(w.end, itemEnd) - Math.max(w.start, timeMs);
            const minLenMs = Math.min(w.end - w.start, dur * 1000);
            return overlapMs > 30000 && minLenMs > 0 && (overlapMs / minLenMs) >= 0.4;
          });
          if (overlapsExisting) {
            return false;
          }
          seenBreakWindows.push({ start: timeMs, end: itemEnd });
          return true;
        }

        if (existingSet.has(timeMs) || seenInBatch.has(timeMs)) {
          return false;
        }
        seenInBatch.add(timeMs);
        return true;
      });
    }

    // If all activities in this batch were already persisted (e.g. retried offline sync), do not re-add
    if (filteredActivities.length === 0) {
      const todayAtt = await prisma.attendance.findUnique({
        where: { userId_date: { userId, date: todayCompany } }
      });
      const sanitizedAtt = todayAtt
        ? sanitizeAttendanceTimes(todayAtt, now)
        : { totalActiveSeconds: 0, totalIdleSeconds: 0, manualPauseSeconds: 0, combinedBreakSeconds: 0, totalWorkSeconds: 0 };

      return res.status(200).json({
        success: true,
        message: 'All activities already processed (deduplicated)',
        totalActiveSeconds: sanitizedAtt.totalActiveSeconds,
        totalIdleSeconds: sanitizedAtt.totalIdleSeconds,
        manualPauseSeconds: sanitizedAtt.manualPauseSeconds,
        combinedBreakSeconds: sanitizedAtt.combinedBreakSeconds,
        totalWorkSeconds: sanitizedAtt.totalWorkSeconds,
        latestVersion: '1.0.10',
        minRequiredVersion: process.env.MIN_AGENT_VERSION || '1.0.0',
        updateUrl: '/updates/latest.yml'
      });
    }

    // Group duration seconds by actual calendar date in company timezone
    const dateGroups: Record<string, { active: number; idle: number; pause: number; minTime: Date; maxTime: Date }> = {};

    const createRecords = filteredActivities.map((item) => {
      const hasInput = (item.mouseClicks && item.mouseClicks > 0) || (item.keystrokes && item.keystrokes > 0);
      const isLockScreen = item.processName?.toLowerCase() === 'lockapp.exe' ||
                           item.processName?.toLowerCase() === 'logonui.exe' ||
                           item.appName === 'Lock Screen';

      const isExplicitPause = isPaused || currentStatus === 'PAUSED';
      const isEffectiveIdle = isExplicitPause || (!hasInput && (
        currentStatus === 'IDLE' ||
        !!item.isIdle ||
        isLockScreen
      ));

      const activeTask = isExplicitPause
        ? (pauseReason || 'Break')
        : (isEffectiveIdle ? 'Away / Idle Break' : (item.taskName || taskName || 'Active Task'));

      const { friendlyName, category } = resolveAppInfo(
        item.processName || item.appName,
        item.windowTitle,
        item.domain,
        isEffectiveIdle,
        item.category
      );

      const duration = item.durationSeconds || 5;
      const itemRecordTime = item.recordedAt ? new Date(item.recordedAt) : now;
      const itemDate = getShiftDateString(itemRecordTime, userShift);

      if (!dateGroups[itemDate]) {
        dateGroups[itemDate] = { active: 0, idle: 0, pause: 0, minTime: itemRecordTime, maxTime: itemRecordTime };
      } else {
        if (itemRecordTime < dateGroups[itemDate].minTime) {
          dateGroups[itemDate].minTime = itemRecordTime;
        }
        if (itemRecordTime > dateGroups[itemDate].maxTime) {
          dateGroups[itemDate].maxTime = itemRecordTime;
        }
      }

      if (isExplicitPause) {
        dateGroups[itemDate].pause += duration;
      } else if (isEffectiveIdle) {
        dateGroups[itemDate].idle += duration;
      } else {
        dateGroups[itemDate].active += duration;
      }

      return {
        userId,
        appName: isExplicitPause ? 'Break' : (isEffectiveIdle ? 'Away / Idle Break' : friendlyName),
        processName: item.processName || item.appName,
        windowTitle: isExplicitPause ? (pauseReason || 'Break') : (isEffectiveIdle ? 'Screen Off / Inactivity Break' : (item.windowTitle || '')),
        domain: item.domain || null,
        url: item.url || null,
        taskName: activeTask,
        comment: item.comment || pauseComment || null,
        category: isEffectiveIdle ? 'IDLE' : category,
        durationSeconds: duration,
        mouseClicks: item.mouseClicks || 0,
        keystrokes: item.keystrokes || 0,
        isIdle: isEffectiveIdle,
        recordedAt: itemRecordTime
      };
    });

    // Auto-detect and credit unrecorded offline / sleep gaps (>60s) between last active time and current batch
    const hasIncomingBreakRecord = filteredActivities.some(
      a => (a.appName === 'Break' || a.isIdle) && (a.durationSeconds || 0) > 60
    );

    if (userRecord?.lastActiveAt && !hasIncomingBreakRecord && !isCatchUp) {
      const todayBounds = getShiftDayBounds(todayCompany, userShift);
      const effectiveStartMs = Math.max(userRecord.lastActiveAt.getTime(), todayBounds.startOfDay.getTime());
      const gapTotalSec = Math.floor((now.getTime() - effectiveStartMs) / 1000);
      const incomingBatchDuration = filteredActivities.reduce((sum, a) => sum + (a.durationSeconds || 30), 0);
      const unrecordedGap = gapTotalSec - incomingBatchDuration;

      // If gap exceeds 60s (laptop lid closed, screen locked, or PC shut down during lunch/break)
      if (unrecordedGap >= 60) {
        const gapEndMs = effectiveStartMs + unrecordedGap * 1000;
        const incomingSignificantBreaks = filteredActivities
          .filter(a => (a.appName === 'Break' || a.isIdle) && (a.durationSeconds || 0) > 60)
          .map(a => {
            const bStart = new Date(a.recordedAt || now).getTime();
            return { startMs: bStart, endMs: bStart + (a.durationSeconds || 0) * 1000 };
          });
        const allBreakWindows = [
          ...existingBreakLogs.map(b => ({
            startMs: b.recordedAt.getTime(),
            endMs: b.recordedAt.getTime() + (b.durationSeconds || 0) * 1000
          })),
          ...incomingSignificantBreaks
        ];
        const alreadyCoveredByBreak = allBreakWindows.some(b => {
          const overlapMs = Math.min(b.endMs, gapEndMs) - Math.max(b.startMs, effectiveStartMs);
          return overlapMs >= 30000;
        });

        if (!alreadyCoveredByBreak) {
          if (!dateGroups[todayCompany]) {
            dateGroups[todayCompany] = {
              active: 0,
              idle: 0,
              pause: 0,
              minTime: userRecord.lastActiveAt,
              maxTime: new Date(effectiveStartMs + 1000)
            };
          }
          dateGroups[todayCompany].idle += unrecordedGap;

          createRecords.push({
            userId,
            appName: 'Break',
            processName: 'System Inactive / Away',
            windowTitle: 'Away / Inactivity Break',
            domain: null,
            url: null,
            taskName: 'Away / Idle Break',
            comment: 'Away / Inactivity Break',
            category: 'IDLE',
            durationSeconds: unrecordedGap,
            mouseClicks: 0,
            keystrokes: 0,
            isIdle: true,
            recordedAt: new Date(effectiveStartMs + 1000)
          });
        }
      }
    }

    await prisma.activityLog.createMany({
      data: createRecords
    });

    let updatedTodaySanitized: any = null;
    let todayShiftClosedWithoutNewWork = false;

    // Update Attendance per date inside an atomic transaction to avoid concurrent overwrite races
    for (const [dateKey, stats] of Object.entries(dateGroups)) {
      await prisma.$transaction(async (tx) => {
        const existingAtt = await tx.attendance.findUnique({
          where: { userId_date: { userId, date: dateKey } }
        });

        if (!existingAtt) {
          const firstSampleLeadMs = !isCatchUp
            ? Math.min(60000, Math.max(0, (stats.active + stats.idle + stats.pause) * 1000))
            : 0;
          const effectiveClockIn = new Date(stats.minTime.getTime() - firstSampleLeadMs);

          const sanitized = sanitizeAttendanceTimes({
            date: dateKey,
            clockInAt: effectiveClockIn,
            clockOutAt: isCatchUp ? now : null,
            totalActiveSeconds: stats.active,
            totalIdleSeconds: stats.idle,
            manualPauseSeconds: stats.pause
          }, now, userShift);

          if (dateKey === todayCompany) {
            updatedTodaySanitized = sanitized;
          }

          await tx.attendance.create({
            data: {
              userId,
              date: dateKey,
              clockInAt: effectiveClockIn,
              clockOutAt: isCatchUp ? now : null,
              totalActiveSeconds: sanitized.totalActiveSeconds,
              totalIdleSeconds: sanitized.totalIdleSeconds,
              manualPauseSeconds: sanitized.manualPauseSeconds,
              totalWorkSeconds: sanitized.totalWorkSeconds,
              status: 'PRESENT',
              pauseReason: isPaused ? (pauseReason || 'Break') : null
            }
          });
        } else {
          // Only reopen a clocked-out today shift if incoming activity was recorded strictly AFTER clockOutAt
          // (so an in-flight batch sent right before Clock Out never undoes Clock Out).
          const todayStr = getShiftDateString(now, userShift);
          const hasActivityAfterClockOut =
            !existingAtt.clockOutAt || stats.maxTime.getTime() > existingAtt.clockOutAt.getTime();
          const shouldReopenShift = !isCatchUp && (dateKey === todayStr) && hasActivityAfterClockOut;

          if (dateKey === todayCompany && existingAtt.clockOutAt && !shouldReopenShift) {
            todayShiftClosedWithoutNewWork = true;
          }

          const rawActive = (existingAtt.totalActiveSeconds || 0) + stats.active;
          const rawIdle = (existingAtt.totalIdleSeconds || 0) + stats.idle;
          const rawPause = ((existingAtt as any).manualPauseSeconds || 0) + stats.pause;

          // If reopening shift, pass clockOutAt as null so physical time bounding calculations include current wall-clock
          const sanitized = sanitizeAttendanceTimes({
            date: dateKey,
            clockInAt: existingAtt.clockInAt,
            clockOutAt: shouldReopenShift ? null : existingAtt.clockOutAt,
            totalActiveSeconds: rawActive,
            totalIdleSeconds: rawIdle,
            manualPauseSeconds: rawPause
          }, now, userShift);

          if (dateKey === todayCompany) {
            updatedTodaySanitized = sanitized;
          }

          await tx.attendance.update({
            where: { id: existingAtt.id },
            data: {
              totalActiveSeconds: sanitized.totalActiveSeconds,
              totalIdleSeconds: sanitized.totalIdleSeconds,
              manualPauseSeconds: sanitized.manualPauseSeconds,
              totalWorkSeconds: sanitized.totalWorkSeconds,
              ...(shouldReopenShift ? { clockOutAt: null } : {}),
              ...(isCatchUp ? {} : { pauseReason: isPaused ? (pauseReason || 'Break') : null })
            }
          });
        }
      });
    }

    // Only update Live status if this is NOT a historical catch-up batch and shift wasn't just clocked out
    const latestItem = activities[activities.length - 1];
    const resolvedLatest = resolveAppInfo(
      latestItem.processName || latestItem.appName,
      latestItem.windowTitle,
      latestItem.domain,
      latestItem.isIdle,
      latestItem.category
    );

    const latestRecord = createRecords[createRecords.length - 1];
    const isLatestIdle = latestRecord ? latestRecord.isIdle : false;
    const hasAnyInput = (clicksPerMinute && clicksPerMinute > 0) ||
                        (keysPerMinute && keysPerMinute > 0) ||
                        createRecords.some(r => (r.mouseClicks && r.mouseClicks > 0) || (r.keystrokes && r.keystrokes > 0));

    let userStatus: 'ONLINE' | 'OFFLINE' | 'IDLE' | 'PAUSED' = 'ONLINE';
    if (isPaused || currentStatus === 'PAUSED') {
      userStatus = 'PAUSED';
    } else if (hasAnyInput) {
      userStatus = 'ONLINE';
    } else if (isLatestIdle || currentStatus === 'IDLE') {
      userStatus = 'IDLE';
    }

    const activeCurrentTask = userStatus === 'PAUSED'
      ? (pauseReason || 'Break')
      : (taskName || latestItem.taskName || (userStatus === 'IDLE' ? 'Away / Idle Break' : 'Active Task'));

    if (!isCatchUp && !todayShiftClosedWithoutNewWork) {
      await prisma.user.update({
        where: { id: userId },
        data: {
          status: userStatus,
          pauseReason: userStatus === 'PAUSED' ? (pauseReason || 'Break') : null,
          pauseComment: userStatus === 'PAUSED' ? (pauseComment || null) : null,
          currentTask: activeCurrentTask,
          lastActiveAt: now,
          currentApp: userStatus === 'PAUSED' ? 'Break' : resolvedLatest.friendlyName,
          currentTitle: userStatus === 'PAUSED' ? (pauseReason || 'Break') : (latestItem.windowTitle || null),
          currentDomain: userStatus === 'PAUSED' ? null : (latestItem.domain || null)
        }
      });

      socketService.broadcastLiveActivity(userId, {
        status: userStatus,
        pauseReason: userStatus === 'PAUSED' ? (pauseReason || 'Break') : null,
        pauseComment: userStatus === 'PAUSED' ? (pauseComment || null) : null,
        currentTask: activeCurrentTask,
        currentApp: resolvedLatest.friendlyName,
        currentTitle: latestItem.windowTitle,
        currentDomain: latestItem.domain,
        clicksPerMinute: clicksPerMinute || 0,
        keysPerMinute: keysPerMinute || 0,
        lastActiveAt: now
      });
    }

    // Reuse already sanitized attendance from this batch or query if missing
    let sanitizedAtt = updatedTodaySanitized;
    if (!sanitizedAtt) {
      const todayAtt = await prisma.attendance.findUnique({
        where: { userId_date: { userId, date: todayCompany } }
      });
      sanitizedAtt = todayAtt
        ? sanitizeAttendanceTimes(todayAtt, now, userShift)
        : { totalActiveSeconds: 0, totalIdleSeconds: 0, manualPauseSeconds: 0, combinedBreakSeconds: 0, totalWorkSeconds: 0 };
    }

    return res.status(200).json({
      success: true,
      message: 'Processed ' + filteredActivities.length + ' activity entries',
      totalActiveSeconds: sanitizedAtt.totalActiveSeconds,
      totalIdleSeconds: sanitizedAtt.totalIdleSeconds,
      manualPauseSeconds: sanitizedAtt.manualPauseSeconds,
      combinedBreakSeconds: sanitizedAtt.combinedBreakSeconds,
      totalWorkSeconds: sanitizedAtt.totalWorkSeconds,
      latestVersion: '1.0.10',
      minRequiredVersion: process.env.MIN_AGENT_VERSION || '1.0.0',
      updateUrl: '/updates/latest.yml'
    });
  } catch (error: any) {
    console.error('Activity upload error:', error);
    return res.status(500).json({ success: false, message: 'Failed to process activity batch', error: error.message });
  }
}

export async function clockOutHandler(req: AuthenticatedRequest, res: Response) {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const now = new Date();
    await prisma.user.update({
      where: { id: userId },
      data: {
        status: 'OFFLINE',
        pauseReason: null,
        pauseComment: null,
        currentTask: null,
        currentApp: null,
        currentTitle: null,
        currentDomain: null
      }
    });

    const activeAtt = await prisma.attendance.findFirst({
      where: { userId, clockOutAt: null },
      orderBy: { createdAt: 'desc' }
    });

    if (activeAtt) {
      await prisma.attendance.update({
        where: { id: activeAtt.id },
        data: { clockOutAt: now }
      });
    }

    // Broadcast OFFLINE immediately to all connected Admin dashboards
    socketService.broadcastUserPresence(userId, 'OFFLINE');
    socketService.broadcastLiveActivity(userId, {
      status: 'OFFLINE',
      pauseReason: null,
      pauseComment: null,
      lastActiveAt: now
    });

    return res.status(200).json({ success: true, message: 'Clocked out successfully' });
  } catch (error: any) {
    console.error('Clock out error:', error);
    return res.status(500).json({ success: false, message: 'Failed to clock out', error: error.message });
  }
}

export async function uploadScreenshotHandler(req: AuthenticatedRequest, res: Response) {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No screenshot file received' });
    }

    const { displayIndex, appName, windowTitle, taskName, isIdle, takenAt } = req.body;
    const now = takenAt ? new Date(takenAt) : new Date();

    const relativePath = path.relative(config.uploadDir, req.file.path).replace(/\\/g, '/');
    const screenshotUrl = '/uploads/' + relativePath;

    const screenshot = await prisma.screenshot.create({
      data: {
        userId,
        filePath: screenshotUrl,
        fileSize: req.file.size,
        displayIndex: displayIndex ? parseInt(displayIndex, 10) : 0,
        appName: appName || null,
        windowTitle: windowTitle || null,
        taskName: taskName || null,
        isIdle: isIdle === 'true' || isIdle === true,
        takenAt: now
      }
    });

    socketService.broadcastScreenshotNotification(userId, {
      screenshotId: screenshot.id,
      filePath: screenshotUrl,
      appName: screenshot.appName,
      windowTitle: screenshot.windowTitle,
      taskName: screenshot.taskName,
      isIdle: screenshot.isIdle,
      takenAt: screenshot.takenAt
    });

    return res.status(201).json({
      success: true,
      message: 'Screenshot saved and indexed successfully',
      screenshot
    });
  } catch (error: any) {
    console.error('Screenshot upload error:', error);
    return res.status(500).json({ success: false, message: 'Failed to upload screenshot', error: error.message });
  }
}