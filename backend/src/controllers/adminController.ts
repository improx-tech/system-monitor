import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import path from 'path';
import fs from 'fs';
import archiver from 'archiver';
import { exec } from 'child_process';
import { prisma } from '../config/prisma';
import { config } from '../config/environment';
import { extractYouTubeVideoTitle } from '../config/appCategories';
import {
  COMPANY_TIMEZONE,
  getCompanyTodayString,
  getDayBounds,
  getShiftDateString,
  getShiftDayBounds,
  resolveEffectiveShiftDate,
  sanitizeAttendanceTimes
} from '../utils/timeZone';
import { socketService } from '../services/socketService';

/**
 * Resolves company-IST (or shift-aware when userId is provided) date boundaries
 * so analytics, reports, and exports never split shifts along UTC midnight.
 */
async function resolveQueryDateBounds(
  userId?: string,
  date?: string,
  startDate?: string,
  endDate?: string
): Promise<{ queryDate: string; startOfDay: Date; endOfDay: Date; userShift: string | null }> {
  let userShift: string | null = null;
  if (userId) {
    const targetUser = await prisma.user.findUnique({ where: { id: userId }, select: { shift: true } });
    userShift = targetUser?.shift || null;
  }

  const queryDate = resolveEffectiveShiftDate(date, userShift);
  if (startDate && endDate) {
    const startBounds = userId ? getShiftDayBounds(startDate, userShift) : getDayBounds(startDate);
    const endBounds = userId ? getShiftDayBounds(endDate, userShift) : getDayBounds(endDate);
    return {
      queryDate,
      startOfDay: startBounds.startOfDay,
      endOfDay: endBounds.endOfDay,
      userShift
    };
  }

  const { startOfDay, endOfDay } = userId ? getShiftDayBounds(queryDate, userShift) : getDayBounds(queryDate);
  return { queryDate, startOfDay, endOfDay, userShift };
}

function buildDetailedReportRow(block: {
  id: string;
  dateStr: string;
  userName: string;
  taskName: string;
  startTime: Date;
  lastTime: Date;
  activeCount: number;
  totalCount: number;
}) {
  const durationMins = Math.max(1, Math.round((block.lastTime.getTime() - block.startTime.getTime()) / 60000));
  const formatIstTime = (d: Date) =>
    d.toLocaleTimeString('en-US', {
      timeZone: COMPANY_TIMEZONE,
      hour: '2-digit',
      minute: '2-digit'
    });
  return {
    id: block.id,
    date: block.dateStr,
    employeeName: block.userName,
    project: 'No project',
    note: block.taskName,
    from: formatIstTime(block.startTime),
    to: formatIstTime(block.lastTime),
    durationMinutes: durationMins,
    activityPercent: Math.min(100, Math.round((block.activeCount / (block.totalCount || 1)) * 100))
  };
}

// Dashboard Overview Statistics
export async function getDashboardStats(req: Request, res: Response) {
  try {
    const requestedDate = (req.query.date as string) || getCompanyTodayString();
    const { startOfDay: targetStart, endOfDay: targetEnd } = getDayBounds(requestedDate);

    // Headcount status
    const employees = await prisma.user.findMany({
      where: { role: 'EMPLOYEE', isActive: true },
      select: { id: true, status: true, name: true, department: true }
    });

    const totalHeadcount = employees.length;
    const onlineCount = employees.filter(e => e.status === 'ONLINE').length;
    const idleCount = employees.filter(e => e.status === 'IDLE' || e.status === 'PAUSED').length;
    const offlineCount = employees.filter(e => e.status === 'OFFLINE').length;

    // Aggregate work hours for selected date (mathematically bounded by real elapsed time)
    const dateAttendances = await prisma.attendance.findMany({
      where: {
        date: requestedDate,
        user: { role: 'EMPLOYEE', isActive: true }
      },
      include: {
        user: { select: { shift: true } }
      }
    });

    const now = new Date();
    const sanitizedAttendances = dateAttendances.map(a => sanitizeAttendanceTimes(a, now, a.user?.shift));

    const totalActiveSecondsToday = sanitizedAttendances.reduce((sum, a) => sum + a.totalActiveSeconds, 0);
    const totalIdleSecondsToday = sanitizedAttendances.reduce((sum, a) => sum + a.combinedBreakSeconds, 0);
    const totalWorkSecondsToday = totalActiveSecondsToday + totalIdleSecondsToday;

    // Top Apps for selected date
    const appLogs = await prisma.activityLog.groupBy({
      by: ['appName', 'category'],
      where: {
        recordedAt: { gte: targetStart, lte: targetEnd },
        isIdle: false
      },
      _sum: { durationSeconds: true },
      orderBy: { _sum: { durationSeconds: 'desc' } },
      take: 6
    });

    const topApps = appLogs.map(item => ({
      name: item.appName,
      category: item.category,
      durationMinutes: Math.round((item._sum.durationSeconds || 0) / 60)
    }));

    // Top Websites for selected date
    const domainLogs = await prisma.activityLog.groupBy({
      by: ['domain'],
      where: {
        recordedAt: { gte: targetStart, lte: targetEnd },
        domain: { not: null },
        isIdle: false
      },
      _sum: { durationSeconds: true },
      orderBy: { _sum: { durationSeconds: 'desc' } },
      take: 6
    });

    const topWebsites = domainLogs.filter(d => d.domain).map(item => ({
      domain: item.domain!,
      durationMinutes: Math.round((item._sum.durationSeconds || 0) / 60)
    }));

    // 7-Day Productivity Trend
    const past7Days: { date: string; activeHours: number; idleHours: number }[] = [];
    const anchorDate = new Date();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(anchorDate.getTime() - i * 24 * 60 * 60 * 1000);
      const dateStr = getCompanyTodayString(d);

      const dayRecords = await prisma.attendance.findMany({
        where: {
          date: dateStr,
          user: { role: 'EMPLOYEE', isActive: true }
        },
        include: {
          user: { select: { shift: true } }
        }
      });

      const sanitizedDay = dayRecords.map(r => sanitizeAttendanceTimes(r, d, r.user?.shift));
      const dayActiveSec = sanitizedDay.reduce((sum, r) => sum + r.totalActiveSeconds, 0);
      const dayIdleSec = sanitizedDay.reduce((sum, r) => sum + r.combinedBreakSeconds, 0);

      past7Days.push({
        date: dateStr,
        activeHours: parseFloat((dayActiveSec / 3600).toFixed(1)),
        idleHours: parseFloat((dayIdleSec / 3600).toFixed(1))
      });
    }

    return res.status(200).json({
      success: true,
      stats: {
        headcount: {
          total: totalHeadcount,
          online: onlineCount,
          idle: idleCount,
          offline: offlineCount
        },
        todayHours: {
          activeHours: parseFloat((totalActiveSecondsToday / 3600).toFixed(2)),
          idleHours: parseFloat((totalIdleSecondsToday / 3600).toFixed(2)),
          totalHours: parseFloat((totalWorkSecondsToday / 3600).toFixed(2))
        },
        topApps,
        topWebsites,
        productivityTrend: past7Days
      }
    });
  } catch (error: any) {
    console.error('getDashboardStats error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch dashboard stats', error: error.message });
  }
}

// Employee Management CRUD
function getStatusSortRank(status?: string | null): number {
  const upper = String(status || '').toUpperCase();
  if (upper === 'ONLINE' || upper === 'WORKING') return 0;
  if (upper === 'PAUSED') return 1;
  if (upper === 'IDLE') return 2;
  return 3; // OFFLINE
}

export async function getEmployees(req: Request, res: Response) {
  try {
    const now = new Date();
    const dayToday = getCompanyTodayString(now);
    const nightToday = getShiftDateString(now, '6:30 PM to 3:30 AM');
    const activeDates = Array.from(new Set([dayToday, nightToday]));

    const employees = await prisma.user.findMany({
      where: { role: 'EMPLOYEE', isActive: true },
      select: {
        id: true,
        name: true,
        email: true,
        department: true,
        shift: true,
        status: true,
        lastActiveAt: true,
        currentApp: true,
        currentTitle: true,
        currentDomain: true,
        createdAt: true,
        attendances: {
          where: { date: { in: activeDates } },
          select: {
            date: true,
            clockInAt: true,
            clockOutAt: true,
            totalActiveSeconds: true,
            totalIdleSeconds: true,
            manualPauseSeconds: true,
            totalWorkSeconds: true
          }
        }
      },
      orderBy: [{ status: 'asc' }, { name: 'asc' }]
    });

    const formatted = employees.map(emp => {
      const empShiftDate = getShiftDateString(now, emp.shift);
      const att = emp.attendances.find(a => a.date === empShiftDate);
      let activeSec = 0;
      let idleSec = 0;
      let pauseSec = 0;
      let combinedBreakIdle = 0;
      let totalWorkSec = 0;

      if (att) {
        const sanitized = sanitizeAttendanceTimes(att, now, emp.shift);
        activeSec = sanitized.totalActiveSeconds;
        idleSec = sanitized.totalIdleSeconds;
        pauseSec = sanitized.manualPauseSeconds;
        combinedBreakIdle = sanitized.combinedBreakSeconds;
        totalWorkSec = sanitized.totalWorkSeconds;
      }

      const isClockedOut = !!att?.clockOutAt && emp.status === 'OFFLINE';
      const effectiveStatus = emp.status;

      return {
        id: emp.id,
        name: emp.name,
        email: emp.email,
        department: emp.department,
        shift: emp.shift,
        activeShiftDate: empShiftDate,
        status: effectiveStatus,
        lastActiveAt: emp.lastActiveAt,
        currentApp: isClockedOut ? null : emp.currentApp,
        currentTitle: isClockedOut ? null : emp.currentTitle,
        currentDomain: isClockedOut ? null : emp.currentDomain,
        clockInAt: att?.clockInAt || null,
        clockOutAt: (emp.status === 'ONLINE' || emp.status === 'PAUSED' || emp.status === 'IDLE') ? null : (att?.clockOutAt || null),
        totalActiveSeconds: activeSec,
        totalIdleSeconds: idleSec,
        manualPauseSeconds: pauseSec,
        combinedBreakSeconds: combinedBreakIdle,
        totalWorkSeconds: totalWorkSec,
        activeHoursToday: parseFloat((activeSec / 3600).toFixed(2)),
        idleHoursToday: parseFloat((combinedBreakIdle / 3600).toFixed(2)),
        totalHoursToday: parseFloat((totalWorkSec / 3600).toFixed(2)),
        createdAt: emp.createdAt
      };
    });

    formatted.sort((a, b) => {
      const rankDiff = getStatusSortRank(a.status) - getStatusSortRank(b.status);
      if (rankDiff !== 0) return rankDiff;
      return a.name.localeCompare(b.name);
    });

    return res.status(200).json({ success: true, employees: formatted });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createEmployee(req: Request, res: Response) {
  try {
    const { name, email, password, department, shift } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ success: false, message: 'Name, email, and password are required.' });
    }

    const existing = await prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() }
    });

    if (existing) {
      if (existing.role === 'ADMIN') {
        return res.status(400).json({ success: false, message: 'This email belongs to the Super Admin. Please enter an employee work email (e.g. employee@improxgroup.com).' });
      }

      // Automatically update & reactivate existing employee account
      const hashedPassword = await bcrypt.hash(password, 10);
      const updated = await prisma.user.update({
        where: { id: existing.id },
        data: {
          name,
          password: hashedPassword,
          department: department || 'General',
          shift: shift || '10:00 AM to 7:00 PM',
          isActive: true,
          status: 'OFFLINE'
        },
        select: {
          id: true,
          name: true,
          email: true,
          department: true,
          shift: true,
          role: true,
          status: true,
          createdAt: true
        }
      });

      return res.status(200).json({
        success: true,
        message: 'Employee account updated and reactivated successfully!',
        employee: updated
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const employee = await prisma.user.create({
      data: {
        name,
        email: email.toLowerCase().trim(),
        password: hashedPassword,
        department: department || 'General',
        shift: shift || '09:00 - 18:00',
        role: 'EMPLOYEE',
        status: 'OFFLINE'
      },
      select: {
        id: true,
        name: true,
        email: true,
        department: true,
        shift: true,
        role: true,
        status: true,
        createdAt: true
      }
    });

    return res.status(201).json({
      success: true,
      message: 'Employee registered successfully',
      employee
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateEmployee(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const { name, email, department, shift, password, isActive } = req.body;

    const updateData: any = {};
    if (name) updateData.name = name;
    
    if (email) {
      const formattedEmail = email.toLowerCase().trim();
      const existingWithEmail = await prisma.user.findFirst({
        where: {
          email: formattedEmail,
          NOT: { id }
        }
      });

      if (existingWithEmail) {
        return res.status(400).json({
          success: false,
          message: `The email "${formattedEmail}" is already assigned to another employee (${existingWithEmail.name}). Please enter a unique email address.`
        });
      }
      updateData.email = formattedEmail;
    }

    if (department) updateData.department = department;
    if (shift) updateData.shift = shift;
    if (typeof isActive === 'boolean') updateData.isActive = isActive;
    if (password) updateData.password = await bcrypt.hash(password, 10);

    const updated = await prisma.user.update({
      where: { id },
      data: updateData,
      select: {
        id: true,
        name: true,
        email: true,
        department: true,
        shift: true,
        role: true,
        status: true,
        isActive: true
      }
    });

    return res.status(200).json({ success: true, message: 'Employee details updated successfully!', employee: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function deleteEmployee(req: Request, res: Response) {
  try {
    const { id } = req.params;

    const user = await prisma.user.findUnique({
      where: { id },
      include: {
        attendances: true,
        activityLogs: true,
        screenshots: true,
        offlineTimes: true
      }
    });

    if (!user) {
      return res.status(404).json({ success: false, message: 'Employee not found.' });
    }

    // 1. Create VPS Archival Backup Directory
    const backupDir = path.join(__dirname, '../../backups/deleted_employees');
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    const timestamp = Date.now();
    const safeName = user.name.replace(/[^a-zA-Z0-9]/g, '_');
    const backupFileName = `backup_${safeName}_${timestamp}.json`;
    const backupFilePath = path.join(backupDir, backupFileName);

    const backupPayload = {
      backupCreatedDate: new Date().toISOString(),
      retentionExpiryDate: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(), // 60 days
      employee: {
        id: user.id,
        name: user.name,
        email: user.email,
        department: user.department,
        shift: user.shift,
        createdAt: user.createdAt
      },
      counts: {
        attendances: user.attendances.length,
        activityLogs: user.activityLogs.length,
        screenshots: user.screenshots.length
      },
      attendances: user.attendances,
      activityLogs: user.activityLogs,
      screenshots: user.screenshots,
      offlineTimes: user.offlineTimes
    };

    fs.writeFileSync(backupFilePath, JSON.stringify(backupPayload, null, 2), 'utf-8');
    console.log(`📦 Created 60-day VPS backup archive: ${backupFilePath}`);

    // 2. Soft-delete employee: Hide from Super Admin panel & alter email so original email is freed for instant re-creation
    const freedEmail = `deleted_${timestamp}_${user.email}`;
    await prisma.user.update({
      where: { id },
      data: {
        isActive: false,
        status: 'OFFLINE',
        email: freedEmail,
        pauseReason: null,
        pauseComment: null,
        currentTask: null,
        currentApp: null,
        currentTitle: null,
        currentDomain: null
      }
    });

    socketService.broadcastUserPresence(id, 'OFFLINE');

    return res.status(200).json({
      success: true,
      message: `Employee ${user.name} removed from Super Admin panel. All records backed up to VPS archive (${backupFileName}) with 60-day retention.`
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Reset single employee's time tracking data for a day back to 0 minutes
export async function resetEmployeeDay(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const { date } = req.body || req.query;

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      return res.status(404).json({ success: false, message: 'Employee not found' });
    }

    const targetDate = resolveEffectiveShiftDate(date as string | undefined, user.shift);

    // 1. Delete attendance record for the date
    await prisma.attendance.deleteMany({
      where: {
        userId: id,
        date: targetDate
      }
    });

    // 2. Delete activity logs for the shift window
    const { startOfDay, endOfDay } = getShiftDayBounds(targetDate, user.shift);
    await prisma.activityLog.deleteMany({
      where: {
        userId: id,
        recordedAt: { gte: startOfDay, lte: endOfDay }
      }
    });

    // 3. Delete screenshots for the date
    await prisma.screenshot.deleteMany({
      where: {
        userId: id,
        takenAt: { gte: startOfDay, lte: endOfDay }
      }
    });

    // 4. Delete offline time records
    try {
      await prisma.offlineTime.deleteMany({
        where: {
          userId: id,
          date: targetDate
        }
      });
    } catch (e) {}

    // 5. Reset user status back to OFFLINE
    await prisma.user.update({
      where: { id },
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

    try {
      socketService.broadcastLiveActivity(id, {
        status: 'OFFLINE',
        pauseReason: null,
        pauseComment: null,
        currentTask: null,
        currentApp: null,
        currentTitle: null,
        currentDomain: null
      });
    } catch (e) {}

    return res.status(200).json({
      success: true,
      message: `Successfully reset time tracking data for ${user.name} for ${targetDate}. Employee can now start fresh from 0 minutes!`
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Real-Time Live Grid Data
export async function getRealtimeGrid(req: Request, res: Response) {
  try {
    const now = new Date();
    const dayToday = getCompanyTodayString(now);
    const nightToday = getShiftDateString(now, '6:30 PM to 3:30 AM');
    const activeDates = Array.from(new Set([dayToday, nightToday]));

    const employees = await prisma.user.findMany({
      where: { role: 'EMPLOYEE', isActive: true },
      select: {
        id: true,
        name: true,
        email: true,
        department: true,
        shift: true,
        status: true,
        pauseReason: true,
        pauseComment: true,
        currentTask: true,
        lastActiveAt: true,
        currentApp: true,
        currentTitle: true,
        currentDomain: true,
        attendances: {
          where: { date: { in: activeDates } },
          select: {
            date: true,
            clockInAt: true,
            clockOutAt: true,
            totalActiveSeconds: true,
            totalIdleSeconds: true,
            manualPauseSeconds: true,
            totalWorkSeconds: true
          }
        },
        screenshots: {
          orderBy: { takenAt: 'desc' },
          take: 1,
          select: {
            id: true,
            filePath: true,
            takenAt: true,
            appName: true,
            windowTitle: true,
            taskName: true
          }
        }
      },
      orderBy: [{ status: 'asc' }, { name: 'asc' }]
    });

    // Aggregate recent 90s activity logs per active employee so Clicks/m & Keys/m stay accurate across 10s polls
    const activeUserIds = employees
      .filter((e) => e.status === 'ONLINE' || e.status === 'IDLE')
      .map((e) => e.id);

    const aggByUser = new Map<string, { clicks: number; keys: number; dur: number }>();
    if (activeUserIds.length > 0) {
      const recentWindow = new Date(now.getTime() - 90 * 1000);
      const recentLogs = await prisma.activityLog.findMany({
        where: {
          userId: { in: activeUserIds },
          recordedAt: { gte: recentWindow }
        },
        orderBy: { recordedAt: 'desc' },
        select: {
          userId: true,
          mouseClicks: true,
          keystrokes: true,
          durationSeconds: true
        }
      });

      for (const log of recentLogs) {
        const prev = aggByUser.get(log.userId) || { clicks: 0, keys: 0, dur: 0 };
        prev.clicks += log.mouseClicks || 0;
        prev.keys += log.keystrokes || 0;
        prev.dur += log.durationSeconds || 30;
        aggByUser.set(log.userId, prev);
      }
    }

    const latestMetricsByUser = new Map<string, { clicksPerMinute: number; keysPerMinute: number }>();
    for (const [uid, agg] of aggByUser.entries()) {
      const denom = Math.max(1, agg.dur);
      latestMetricsByUser.set(uid, {
        clicksPerMinute: Math.round((agg.clicks / denom) * 60),
        keysPerMinute: Math.round((agg.keys / denom) * 60)
      });
    }

    const grid = employees.map(emp => {
      const empShiftDate = getShiftDateString(now, emp.shift);
      const att = emp.attendances.find(a => a.date === empShiftDate);
      const latestScreen = emp.screenshots[0];
      const sanitized = att ? sanitizeAttendanceTimes(att, now, emp.shift) : { totalActiveSeconds: 0, combinedBreakSeconds: 0 };
      const isClockedOut = !!att?.clockOutAt && emp.status === 'OFFLINE';
      const effectiveStatus = isClockedOut ? 'OFFLINE' : emp.status;
      const liveRates = effectiveStatus === 'ONLINE' ? latestMetricsByUser.get(emp.id) : undefined;
      return {
        id: emp.id,
        name: emp.name,
        email: emp.email,
        department: emp.department,
        status: effectiveStatus,
        pauseReason: isClockedOut ? null : emp.pauseReason,
        pauseComment: isClockedOut ? null : emp.pauseComment,
        currentTask: isClockedOut ? null : (emp.currentTask || emp.currentApp || 'Active Work'),
        lastActiveAt: emp.lastActiveAt,
        currentApp: isClockedOut ? null : (emp.currentApp || 'None'),
        currentTitle: isClockedOut ? null : (emp.currentTitle || ''),
        currentDomain: isClockedOut ? null : (emp.currentDomain || ''),
        clockInAt: att?.clockInAt || null,
        activeHoursToday: parseFloat((sanitized.totalActiveSeconds / 3600).toFixed(2)),
        idleHoursToday: parseFloat((sanitized.combinedBreakSeconds / 3600).toFixed(2)),
        clicksPerMinute: liveRates?.clicksPerMinute ?? 0,
        keysPerMinute: liveRates?.keysPerMinute ?? 0,
        latestScreenshot: isClockedOut ? null : (latestScreen || null)
      };
    });

    grid.sort((a, b) => {
      const rankDiff = getStatusSortRank(a.status) - getStatusSortRank(b.status);
      if (rankDiff !== 0) return rankDiff;
      return a.name.localeCompare(b.name);
    });

    return res.status(200).json({ success: true, grid });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Screenshots Gallery & Retrieval
export async function getScreenshots(req: Request, res: Response) {
  try {
    const { userId, date } = req.query as { userId?: string; date?: string };
    let targetShift: string | null = null;
    if (userId) {
      const targetUser = await prisma.user.findUnique({ where: { id: userId }, select: { shift: true } });
      targetShift = targetUser?.shift || null;
    }

    const queryDate = resolveEffectiveShiftDate(date, targetShift);
    const { startOfDay, endOfDay } = getShiftDayBounds(queryDate, targetShift);

    const whereClause: any = {
      takenAt: { gte: startOfDay, lte: endOfDay },
      user: { isActive: true }
    };

    if (userId) {
      whereClause.userId = userId;
    }

    const screenshots = await prisma.screenshot.findMany({
      where: whereClause,
      include: {
        user: {
          select: { id: true, name: true, email: true, department: true }
        }
      },
      orderBy: { takenAt: 'desc' }
    });

    // Compute exact 10-minute activity score (70 keys, 25 clicks = 100%) for each screenshot
    const enrichedScreenshots = await Promise.all(
      screenshots.map(async (shot) => {
        const windowStart = new Date(shot.takenAt.getTime() - 10 * 60 * 1000);
        const windowEnd = shot.takenAt;

        const agg = await prisma.activityLog.aggregate({
          where: {
            userId: shot.userId,
            recordedAt: { gte: windowStart, lte: windowEnd }
          },
          _sum: {
            keystrokes: true,
            mouseClicks: true
          }
        });

        const totalKeys = agg._sum.keystrokes || 0;
        const totalClicks = agg._sum.mouseClicks || 0;

        let activityPercent = 0;
        if (!shot.isIdle && (totalKeys > 0 || totalClicks > 0)) {
          const keyScore = Math.min(1.0, totalKeys / 70);
          const clickScore = Math.min(1.0, totalClicks / 25);
          activityPercent = Math.min(100, Math.max(0, Math.round((keyScore * 60) + (clickScore * 40))));
        }

        return {
          ...shot,
          activityPercent,
          intervalKeys: totalKeys,
          intervalClicks: totalClicks
        };
      })
    );

    return res.status(200).json({
      success: true,
      date: queryDate,
      count: enrichedScreenshots.length,
      screenshots: enrichedScreenshots
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// 1-Click ZIP Export for Screenshots
export async function exportScreenshotsZip(req: Request, res: Response) {
  try {
    const { userId, date } = req.query as { userId?: string; date?: string };
    const { queryDate, startOfDay, endOfDay } = await resolveQueryDateBounds(userId, date);

    const whereClause: any = {
      takenAt: { gte: startOfDay, lte: endOfDay }
    };
    if (userId) whereClause.userId = userId;

    const screenshots = await prisma.screenshot.findMany({
      where: whereClause,
      include: { user: { select: { name: true } } }
    });

    if (screenshots.length === 0) {
      return res.status(404).json({ success: false, message: 'No screenshots found for the selected date.' });
    }

    const archive = archiver('zip', { zlib: { level: 6 } });
    const filename = 'screenshots-' + queryDate + '-' + (userId || 'all') + '.zip';

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');

    archive.pipe(res);

    for (const s of screenshots) {
      const relative = s.filePath.replace(/^\/uploads\//, '');
      const absolutePath = path.join(config.uploadDir, relative);
      if (fs.existsSync(absolutePath)) {
        const entryName = s.user.name.replace(/\s+/g, '_') + '/' + path.basename(absolutePath);
        archive.file(absolutePath, { name: entryName });
      }
    }

    await archive.finalize();
  } catch (error: any) {
    console.error('ZIP export error:', error);
    return res.status(500).json({ success: false, message: 'Error generating ZIP archive', error: error.message });
  }
}

function formatTimeRange(start: Date, end: Date): string {
  try {
    const fmt = (d: Date) =>
      d.toLocaleTimeString('en-US', {
        timeZone: 'Asia/Kolkata',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
      }).toLowerCase();
    return `${fmt(start)} - ${fmt(end)}`;
  } catch (e) {
    let h = start.getHours();
    const m = start.getMinutes().toString().padStart(2, '0');
    const ampm = h >= 12 ? 'pm' : 'am';
    h = h % 12 || 12;
    return `${h}:${m}${ampm} - ${end.getHours() % 12 || 12}:${end.getMinutes().toString().padStart(2, '0')}`;
  }
}

// Helper to construct granular timeline intervals with attached screenshots
export function buildTimelineIntervals(
  logs: any[],
  screenshots: any[],
  offlineTimes: any[] = []
) {
  const sortedLogs = [...logs].sort((a, b) => new Date(a.recordedAt).getTime() - new Date(b.recordedAt).getTime());
  const sortedScreens = [...screenshots].sort((a, b) => new Date(a.takenAt).getTime() - new Date(b.takenAt).getTime());

  const intervals: any[] = [];
  let currentGroup: any = null;

  for (const log of sortedLogs) {
    const logStartMs = new Date(log.recordedAt).getTime();
    const logDurSec = log.durationSeconds || 30;
    const logEndMs = logStartMs + logDurSec * 1000;
    const taskName = log.taskName || log.appName || 'Active Work';
    const isIdle = !!log.isIdle;
    const category = isIdle ? 'IDLE' : (log.category || 'WORK');

    if (!currentGroup) {
      currentGroup = {
        startTime: new Date(logStartMs),
        endTime: new Date(logEndMs),
        taskName,
        category,
        isIdle,
        appName: log.appName,
        windowTitle: log.windowTitle,
        comment: log.comment,
        durationSeconds: logDurSec,
        clicks: log.mouseClicks || 0,
        keystrokes: log.keystrokes || 0,
        logIds: [log.id]
      };
    } else {
      const prevEndMs = currentGroup.endTime.getTime();
      const timeDiffSec = (logStartMs - prevEndMs) / 1000;
      const overlapsPrev = logStartMs < prevEndMs;
      const bothIdleBreak = currentGroup.isIdle && isIdle;

      // Merge contiguous same-task blocks, OR overlapping/adjacent break blocks (e.g. sleep + lock)
      const shouldMerge =
        (bothIdleBreak && timeDiffSec <= 90) ||
        (currentGroup.taskName === taskName &&
          currentGroup.category === category &&
          currentGroup.isIdle === isIdle &&
          timeDiffSec <= 90);

      if (shouldMerge) {
        // Clip any overlapping portion so duplicate/overlapping break or retry logs never double-count
        const nonOverlapStartMs = Math.max(logStartMs, prevEndMs);
        const addedSec = Math.max(0, Math.round((logEndMs - nonOverlapStartMs) / 1000));

        if (logEndMs > prevEndMs) {
          currentGroup.endTime = new Date(logEndMs);
        }
        currentGroup.durationSeconds += addedSec;
        if (addedSec > 0 || !bothIdleBreak) {
          currentGroup.clicks += log.mouseClicks || 0;
          currentGroup.keystrokes += log.keystrokes || 0;
        }
        currentGroup.logIds.push(log.id);
        if (log.comment) currentGroup.comment = log.comment;
      } else {
        // If a new non-matching interval overlaps an already-accounted window, clip its start
        const clippedStartMs = overlapsPrev ? prevEndMs : logStartMs;
        const clippedDurSec = Math.max(0, Math.round((logEndMs - clippedStartMs) / 1000));
        if (clippedDurSec <= 0) {
          continue;
        }

        intervals.push(currentGroup);
        currentGroup = {
          startTime: new Date(clippedStartMs),
          endTime: new Date(logEndMs),
          taskName,
          category,
          isIdle,
          appName: log.appName,
          windowTitle: log.windowTitle,
          comment: log.comment,
          durationSeconds: clippedDurSec,
          clicks: log.mouseClicks || 0,
          keystrokes: log.keystrokes || 0,
          logIds: [log.id]
        };
      }
    }
  }

  if (currentGroup) {
    intervals.push(currentGroup);
  }

  for (const off of offlineTimes) {
    intervals.push({
      id: off.id,
      startTime: new Date(off.startTime),
      endTime: new Date(off.endTime),
      taskName: off.taskName,
      category: off.category || 'WORK',
      isIdle: false,
      isOfflineTime: true,
      appName: 'Offline Work',
      windowTitle: off.reason || 'Offline Time Logged',
      comment: off.reason || '',
      durationSeconds: (off.durationMinutes || 0) * 60,
      clicks: 0,
      keystrokes: 0,
      screenshots: []
    });
  }

  intervals.sort((a, b) => a.startTime.getTime() - b.startTime.getTime());

  return intervals.map((inv) => {
    const invStartMs = inv.startTime.getTime() - 45000;
    const invEndMs = inv.endTime.getTime() + 45000;

    const matchedScreens = inv.isOfflineTime
      ? []
      : sortedScreens.filter((s) => {
          const sTime = new Date(s.takenAt).getTime();
          return sTime >= invStartMs && sTime <= invEndMs;
        });

    return {
      id: inv.id || `${inv.startTime.toISOString()}-${inv.taskName}`,
      startTime: inv.startTime.toISOString(),
      endTime: inv.endTime.toISOString(),
      timeRangeFormatted: formatTimeRange(inv.startTime, inv.endTime),
      taskName: inv.taskName,
      category: inv.category,
      isIdle: inv.isIdle,
      isOfflineTime: !!inv.isOfflineTime,
      appName: inv.appName,
      windowTitle: inv.windowTitle,
      comment: inv.comment,
      durationMinutes: Math.round(inv.durationSeconds / 60),
      durationSeconds: inv.durationSeconds,
      clicks: inv.clicks,
      keystrokes: inv.keystrokes,
      screenshots: matchedScreens,
      hasScreenshot: matchedScreens.length > 0
    };
  });
}

/**
 * Reconciles timeline intervals against attendance break totals so the Break tab sum
 * matches the sanitized Break / Idle KPI, surfacing unrecorded sleep/away gaps and live ongoing breaks.
 */
export function reconcileTimelineBreaks(
  intervals: any[],
  attendance: { date?: string; clockInAt?: Date | string | null; clockOutAt?: Date | string | null } | null | undefined,
  sanitizedAtt: { combinedBreakSeconds: number } | null | undefined,
  asOf: Date = new Date(),
  userStatus?: string,
  shift?: string | null
) {
  if (!attendance?.clockInAt || !sanitizedAtt || sanitizedAtt.combinedBreakSeconds < 0) {
    return intervals;
  }

  const isBreakInterval = (inv: any) => Boolean(inv.isIdle || inv.category === 'IDLE');

  const loggedBreakSec = intervals
    .filter(isBreakInterval)
    .reduce((sum, inv) => sum + Math.max(0, Number(inv.durationSeconds) || 0), 0);

  let missingSec = Math.round(sanitizedAtt.combinedBreakSeconds) - Math.round(loggedBreakSec);
  if (missingSec === 0) {
    return intervals;
  }

  const clockInMs = new Date(attendance.clockInAt).getTime();

  // If recorded break logs exceed clamped shift break time (e.g. legacy pre-clock-in logs), trim excess cleanly
  if (missingSec < 0) {
    let excessSec = -missingSec;
    const adjusted = [...intervals];
    const idleIndices = adjusted
      .map((inv, idx) => ({ idx, preClockIn: new Date(inv.startTime).getTime() < clockInMs }))
      .filter(({ idx }) => isBreakInterval(adjusted[idx]))
      .sort((a, b) => (a.preClockIn === b.preClockIn ? b.idx - a.idx : a.preClockIn ? -1 : 1));

    for (const { idx } of idleIndices) {
      if (excessSec <= 0) break;
      const curDur = Math.max(0, Number(adjusted[idx].durationSeconds) || 0);
      const cut = Math.min(curDur, excessSec);
      const nextDur = curDur - cut;
      excessSec -= cut;
      const startDate = new Date(adjusted[idx].startTime);
      const nextEndDate = new Date(startDate.getTime() + nextDur * 1000);
      adjusted[idx] = {
        ...adjusted[idx],
        category: 'IDLE',
        isIdle: true,
        endTime: nextEndDate.toISOString(),
        timeRangeFormatted: formatTimeRange(startDate, nextEndDate),
        durationSeconds: nextDur,
        durationMinutes: Math.round(nextDur / 60)
      };
    }

    return adjusted.filter((inv) => !isBreakInterval(inv) || (inv.durationSeconds || 0) > 0);
  }

  if (sanitizedAtt.combinedBreakSeconds <= 0) {
    return intervals;
  }

  let shiftEndMs = attendance.clockOutAt ? new Date(attendance.clockOutAt).getTime() : asOf.getTime();
  if (!attendance.clockOutAt && attendance.date) {
    const bounds = getShiftDayBounds(attendance.date, shift);
    if (bounds.endOfDay.getTime() < shiftEndMs) {
      shiftEndMs = bounds.endOfDay.getTime();
    }
  }
  if (shiftEndMs <= clockInMs) {
    return intervals;
  }

  const isOpenTodayShift =
    !attendance.clockOutAt && (!attendance.date || attendance.date === getShiftDateString(asOf, shift));

  const sorted = [...intervals].sort(
    (a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
  );

  type GapSlot = { kind: 'leading' | 'interior' | 'trailing'; startMs: number; endMs: number; gapSec: number };
  const gaps: GapSlot[] = [];
  let coveredEndMs = clockInMs;

  for (const inv of sorted) {
    const invStartMs = new Date(inv.startTime).getTime();
    const invEndMs = new Date(inv.endTime).getTime();
    if (invStartMs > coveredEndMs) {
      const gStart = Math.max(coveredEndMs, clockInMs);
      const gEnd = Math.min(invStartMs, shiftEndMs);
      const gSec = Math.floor((gEnd - gStart) / 1000);
      if (gSec > 0) {
        gaps.push({
          kind: gStart === clockInMs ? 'leading' : 'interior',
          startMs: gStart,
          endMs: gEnd,
          gapSec: gSec
        });
      }
    }
    coveredEndMs = Math.max(coveredEndMs, Math.min(invEndMs, shiftEndMs));
  }

  if (shiftEndMs > coveredEndMs) {
    const gSec = Math.floor((shiftEndMs - coveredEndMs) / 1000);
    if (gSec > 0) {
      gaps.push({
        kind: 'trailing',
        startMs: coveredEndMs,
        endMs: shiftEndMs,
        gapSec: gSec
      });
    }
  }

  const reconciled = [...sorted];
  const syntheticIds = new Set<string>();
  const gapsBySize = [...gaps].sort((a, b) => b.gapSec - a.gapSec);

  for (const g of gapsBySize) {
    if (missingSec < 10 || g.gapSec < 10) break;
    const allocSec = Math.min(missingSec, g.gapSec);
    if (allocSec < 10) break;

    const isLiveTrailing = g.kind === 'trailing' && isOpenTodayShift;
    const startDate = new Date(g.startMs);
    const endDate = new Date(g.startMs + allocSec * 1000);
    const id = `reconciled-break-${g.startMs}`;
    syntheticIds.add(id);

    reconciled.push({
      id,
      startTime: startDate.toISOString(),
      endTime: endDate.toISOString(),
      timeRangeFormatted: formatTimeRange(startDate, endDate),
      taskName: isLiveTrailing ? 'Current Break / Away' : 'Away / Idle Break',
      category: 'IDLE',
      isIdle: true,
      isOfflineTime: false,
      appName: isLiveTrailing ? 'Current Break' : 'Away / Inactivity Break',
      windowTitle: null,
      comment: isLiveTrailing
        ? (userStatus === 'PAUSED'
            ? 'Employee is currently on a manual break'
            : 'Active shift — currently away / offline')
        : 'Active Window: Screen Off / Inactivity / Offline Break',
      durationMinutes: Math.round(allocSec / 60),
      durationSeconds: allocSec,
      clicks: 0,
      keystrokes: 0,
      screenshots: [],
      hasScreenshot: false
    });

    missingSec -= allocSec;
  }

  // Absorb any remaining small rounding/batch-boundary difference so Break tab sum === Break/Idle KPI
  if (missingSec > 0) {
    const syntheticIdx = reconciled.reduce(
      (best, inv, idx) => (syntheticIds.has(inv.id) ? idx : best),
      -1
    );
    const lastIdleIdx = reconciled.reduce(
      (best, inv, idx) => (isBreakInterval(inv) ? idx : best),
      -1
    );
    const targetIdx = syntheticIdx !== -1 ? syntheticIdx : lastIdleIdx;

    if (targetIdx !== -1) {
      const target = reconciled[targetIdx];
      const nextDuration = Math.max(0, (Number(target.durationSeconds) || 0) + missingSec);
      reconciled[targetIdx] = {
        ...target,
        category: 'IDLE',
        isIdle: true,
        durationSeconds: nextDuration,
        durationMinutes: Math.round(nextDuration / 60)
      };
    } else {
      const startMs = Math.max(clockInMs, shiftEndMs - missingSec * 1000);
      const startDate = new Date(startMs);
      const endDate = new Date(shiftEndMs);
      reconciled.push({
        id: `reconciled-break-${startMs}`,
        startTime: startDate.toISOString(),
        endTime: endDate.toISOString(),
        timeRangeFormatted: formatTimeRange(startDate, endDate),
        taskName: isOpenTodayShift ? 'Current Break / Away' : 'Away / Idle Break',
        category: 'IDLE',
        isIdle: true,
        isOfflineTime: false,
        appName: isOpenTodayShift ? 'Current Break' : 'Away / Inactivity Break',
        windowTitle: null,
        comment: 'Active Window: Screen Off / Inactivity / Offline Break',
        durationMinutes: Math.round(missingSec / 60),
        durationSeconds: missingSec,
        clicks: 0,
        keystrokes: 0,
        screenshots: [],
        hasScreenshot: false
      });
    }
  }

  reconciled.sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());
  return reconciled;
}

// 24-Hour Visual Activity Timeline (Scrin.io-Style)
export async function getActivityTimeline(req: Request, res: Response) {
  try {
    const { userId, date } = req.query as { userId: string; date?: string };
    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, department: true, shift: true, currentTask: true, status: true }
    });

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const now = new Date();
    const queryDate = resolveEffectiveShiftDate(date, user.shift, now);
    const { startOfDay, endOfDay } = getShiftDayBounds(queryDate, user.shift);

    const [logs, attendance, screenshots, offlineTimes] = await Promise.all([
      prisma.activityLog.findMany({
        where: {
          userId,
          recordedAt: { gte: startOfDay, lte: endOfDay }
        },
        orderBy: { recordedAt: 'asc' }
      }),
      prisma.attendance.findUnique({
        where: { userId_date: { userId, date: queryDate } }
      }),
      prisma.screenshot.findMany({
        where: {
          userId,
          takenAt: { gte: startOfDay, lte: endOfDay }
        },
        orderBy: { takenAt: 'asc' },
        select: { id: true, filePath: true, appName: true, windowTitle: true, taskName: true, takenAt: true, isIdle: true }
      }),
      prisma.offlineTime.findMany({
        where: {
          userId,
          date: queryDate
        },
        orderBy: { startTime: 'asc' }
      })
    ]);

    const rawIntervals = buildTimelineIntervals(logs, screenshots, offlineTimes);

    const sanitizedAtt = attendance ? sanitizeAttendanceTimes(attendance, now, user.shift) : null;
    const intervals = reconcileTimelineBreaks(rawIntervals, attendance, sanitizedAtt, now, user?.status, user.shift);

    return res.status(200).json({
      success: true,
      user,
      date: queryDate,
      attendance: sanitizedAtt ? {
        ...attendance,
        clockOutAt: (user?.status === 'ONLINE' || user?.status === 'PAUSED' || user?.status === 'IDLE') ? null : attendance?.clockOutAt,
        totalActiveSeconds: sanitizedAtt.totalActiveSeconds,
        totalIdleSeconds: sanitizedAtt.totalIdleSeconds,
        manualPauseSeconds: sanitizedAtt.manualPauseSeconds,
        combinedBreakSeconds: sanitizedAtt.combinedBreakSeconds,
        totalWorkSeconds: sanitizedAtt.totalWorkSeconds
      } : {
        clockInAt: null,
        clockOutAt: null,
        totalActiveSeconds: 0,
        totalIdleSeconds: 0,
        manualPauseSeconds: 0,
        combinedBreakSeconds: 0,
        totalWorkSeconds: 0
      },
      activityBlocks: logs,
      intervals,
      screenshots,
      offlineTimes
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// App Usage Analytics
export async function getAppAnalytics(req: Request, res: Response) {
  try {
    const { userId, date } = req.query as { userId?: string; date?: string };
    const { queryDate, startOfDay, endOfDay } = await resolveQueryDateBounds(userId, date);

    const whereClause: any = {
      recordedAt: { gte: startOfDay, lte: endOfDay },
      isIdle: false,
      user: { isActive: true }
    };
    if (userId) whereClause.userId = userId;

    const appUsage = await prisma.activityLog.groupBy({
      by: ['appName', 'category'],
      where: whereClause,
      _sum: { durationSeconds: true, mouseClicks: true, keystrokes: true },
      _count: { id: true },
      orderBy: { _sum: { durationSeconds: 'desc' } }
    });

    const totalSeconds = appUsage.reduce((sum, item) => sum + (item._sum.durationSeconds || 0), 0);

    const formatted = appUsage.map(item => {
      const sec = item._sum.durationSeconds || 0;
      return {
        appName: item.appName,
        category: item.category,
        totalMinutes: Math.round(sec / 60),
        totalHours: parseFloat((sec / 3600).toFixed(2)),
        percentage: totalSeconds > 0 ? parseFloat(((sec / totalSeconds) * 100).toFixed(1)) : 0,
        clicks: item._sum.mouseClicks || 0,
        keystrokes: item._sum.keystrokes || 0,
        sessionCount: item._count.id
      };
    });

    return res.status(200).json({ success: true, date: queryDate, totalSeconds, apps: formatted });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Web Browsing Analytics
export async function getWebAnalytics(req: Request, res: Response) {
  try {
    const { userId, date } = req.query as { userId?: string; date?: string };
    const { queryDate, startOfDay, endOfDay } = await resolveQueryDateBounds(userId, date);

    const whereClause: any = {
      recordedAt: { gte: startOfDay, lte: endOfDay },
      domain: { not: null },
      isIdle: false,
      user: { isActive: true }
    };
    if (userId) whereClause.userId = userId;

    const webUsage = await prisma.activityLog.groupBy({
      by: ['domain'],
      where: whereClause,
      _sum: { durationSeconds: true },
      _count: { id: true },
      orderBy: { _sum: { durationSeconds: 'desc' } }
    });

    const totalWebSeconds = webUsage.reduce((sum, item) => sum + (item._sum.durationSeconds || 0), 0);

    const formatted = webUsage.filter(w => w.domain).map(item => {
      const sec = item._sum.durationSeconds || 0;
      return {
        domain: item.domain!,
        totalMinutes: Math.round(sec / 60),
        totalHours: parseFloat((sec / 3600).toFixed(2)),
        percentage: totalWebSeconds > 0 ? parseFloat(((sec / totalWebSeconds) * 100).toFixed(1)) : 0,
        visitCount: item._count.id
      };
    });

    return res.status(200).json({ success: true, date: queryDate, websites: formatted });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Timesheets & Attendance Reports
export async function getTimesheets(req: Request, res: Response) {
  try {
    const { date, startDate, endDate, department } = req.query as {
      date?: string;
      startDate?: string;
      endDate?: string;
      department?: string;
    };

    const queryDate = date || getCompanyTodayString();

    const whereClause: any = {
      user: {
        isActive: true,
        ...(department ? { department } : {})
      }
    };
    if (startDate && endDate) {
      whereClause.date = { gte: startDate, lte: endDate };
    } else {
      whereClause.date = queryDate;
    }

    const attendances = await prisma.attendance.findMany({
      where: whereClause,
      include: {
        user: {
          select: { id: true, name: true, email: true, department: true, shift: true }
        }
      },
      orderBy: [{ date: 'desc' }, { user: { name: 'asc' } }]
    });

    const now = new Date();
    const formatted = attendances.map(a => {
      const sanitized = sanitizeAttendanceTimes(a, now, a.user?.shift);
      const activeHours = parseFloat((sanitized.totalActiveSeconds / 3600).toFixed(2));
      const idleHours = parseFloat((sanitized.combinedBreakSeconds / 3600).toFixed(2));
      const totalHours = parseFloat((sanitized.totalWorkSeconds / 3600).toFixed(2));
      const productivityScore = totalHours > 0 ? Math.min(100, Math.round((activeHours / totalHours) * 100)) : 0;

      return {
        id: a.id,
        employeeName: a.user.name,
        employeeEmail: a.user.email,
        department: a.user.department,
        shift: a.user.shift,
        date: a.date,
        clockInAt: a.clockInAt,
        clockOutAt: a.clockOutAt,
        totalActiveSeconds: sanitized.totalActiveSeconds,
        totalIdleSeconds: sanitized.combinedBreakSeconds,
        manualPauseSeconds: sanitized.manualPauseSeconds,
        totalWorkSeconds: sanitized.totalWorkSeconds,
        activeHours,
        idleHours,
        totalHours,
        productivityScore,
        status: a.status,
        pauseReason: (a as any).pauseReason || null
      };
    });

    return res.status(200).json({ success: true, timesheets: formatted });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function wipeDatabaseData(req: Request, res: Response) {
  try {
    await prisma.activityLog.deleteMany({});
    await prisma.screenshot.deleteMany({});
    await prisma.attendance.deleteMany({});
    try { await prisma.offlineTime.deleteMany({}); } catch (e) {}
    await prisma.user.deleteMany({
      where: { role: 'EMPLOYEE' }
    });
    await prisma.user.updateMany({
      where: { role: 'ADMIN' },
      data: {
        status: 'OFFLINE',
        pauseReason: null,
        pauseComment: null,
        currentApp: null,
        currentTitle: null,
        currentDomain: null
      }
    });

    return res.status(200).json({
      success: true,
      message: 'Database fully wiped. All old employees, activity logs, screenshots, and attendance cleared.'
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function deleteTimesheet(req: Request, res: Response) {
  try {
    const { id } = req.params;
    await prisma.attendance.delete({
      where: { id }
    });
    return res.status(200).json({ success: true, message: 'Timesheet record deleted' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// 1-Click CSV Timesheet Export
export async function exportTimesheetsCSV(req: Request, res: Response) {
  try {
    const { startDate, endDate, date } = req.query as { startDate?: string; endDate?: string; date?: string };
    const queryDate = date || getCompanyTodayString();

    const whereClause: any = {
      user: { isActive: true }
    };
    if (startDate && endDate) {
      whereClause.date = { gte: startDate, lte: endDate };
    } else {
      whereClause.date = queryDate;
    }

    const records = await prisma.attendance.findMany({
      where: whereClause,
      include: { user: { select: { name: true, email: true, department: true, shift: true } } },
      orderBy: [{ date: 'desc' }, { user: { name: 'asc' } }]
    });

    const now = new Date();
    const csvCell = (val: string | null | undefined) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const formatCsvTime = (d?: Date | null) =>
      d
        ? d.toLocaleTimeString('en-US', {
            timeZone: COMPANY_TIMEZONE,
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
          })
        : 'N/A';

    const headers = ['Employee Name', 'Email', 'Department', 'Shift', 'Date', 'Clock In', 'Clock Out', 'Active Hours', 'Idle Hours', 'Total Hours', 'Productivity %', 'Status'];
    const rows = records.map(r => {
      const sanitized = sanitizeAttendanceTimes(r, now, r.user?.shift);
      const act = (sanitized.totalActiveSeconds / 3600).toFixed(2);
      const idl = (sanitized.combinedBreakSeconds / 3600).toFixed(2);
      const tot = (sanitized.totalWorkSeconds / 3600).toFixed(2);
      const score = sanitized.totalWorkSeconds > 0
        ? Math.min(100, Math.round((sanitized.totalActiveSeconds / sanitized.totalWorkSeconds) * 100))
        : 0;
      const inTime = formatCsvTime(r.clockInAt);
      const outTime = formatCsvTime(r.clockOutAt);

      return [
        csvCell(r.user.name),
        csvCell(r.user.email),
        csvCell(r.user.department),
        csvCell(r.user.shift),
        csvCell(r.date),
        csvCell(inTime),
        csvCell(outTime),
        act,
        idl,
        tot,
        score + '%',
        csvCell(r.status)
      ].join(',');
    });

    const csvContent = [headers.join(','), ...rows].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="timesheet-export-' + queryDate + '.csv"');
    return res.status(200).send(csvContent);
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Change Management — List admin/manager accounts (no sensitive fields)
export async function getAdminAccounts(req: Request, res: Response) {
  try {
    const accounts = await prisma.user.findMany({
      where: {
        role: { in: ['ADMIN', 'MANAGER'] },
        isActive: true
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        department: true
      },
      orderBy: [{ role: 'asc' }, { name: 'asc' }]
    });

    return res.status(200).json({ success: true, accounts });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Change Management — Update admin/super-admin credentials (email / password)
export async function changeAdminCredentials(req: Request, res: Response) {
  try {
    const adminUser = (req as any).user;
    const { targetUserId, currentPassword, newPassword, newEmail } = req.body;

    if (!currentPassword) {
      return res.status(400).json({ success: false, message: 'Your current admin password is required for verification.' });
    }

    const actingAdmin = await prisma.user.findUnique({ where: { id: adminUser.userId } });
    if (!actingAdmin) {
      return res.status(404).json({ success: false, message: 'Authenticated admin user not found.' });
    }

    const passwordMatch = await bcrypt.compare(currentPassword, actingAdmin.password);
    if (!passwordMatch) {
      return res.status(401).json({ success: false, message: 'Your current admin password is incorrect.' });
    }

    const resolvedTargetId = (targetUserId && typeof targetUserId === 'string') ? targetUserId : actingAdmin.id;

    // Non-ADMIN managers may only modify their own credentials
    if (actingAdmin.role !== 'ADMIN' && resolvedTargetId !== actingAdmin.id) {
      return res.status(403).json({ success: false, message: 'Only Admin / Super Admin can update another admin account.' });
    }

    const targetAccount = await prisma.user.findUnique({ where: { id: resolvedTargetId } });
    if (!targetAccount || (targetAccount.role !== 'ADMIN' && targetAccount.role !== 'MANAGER')) {
      return res.status(404).json({ success: false, message: 'Target admin account not found.' });
    }

    const updateData: any = {};
    const cleanEmail = typeof newEmail === 'string' ? newEmail.toLowerCase().trim() : '';

    if (cleanEmail && cleanEmail !== targetAccount.email) {
      const existing = await prisma.user.findUnique({ where: { email: cleanEmail } });
      if (existing && existing.id !== targetAccount.id) {
        return res.status(409).json({ success: false, message: 'That email is already in use by another account.' });
      }
      updateData.email = cleanEmail;
    }

    if (newPassword) {
      if (newPassword.length < 8) {
        return res.status(400).json({ success: false, message: 'New password must be at least 8 characters.' });
      }
      updateData.password = await bcrypt.hash(newPassword, 12);
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ success: false, message: 'No changes provided. Please supply a new email or new password.' });
    }

    const updated = await prisma.user.update({
      where: { id: targetAccount.id },
      data: updateData,
      select: { id: true, name: true, email: true, role: true }
    });

    const changes: string[] = [];
    if (updateData.email) changes.push('email');
    if (updateData.password) changes.push('password');

    return res.status(200).json({
      success: true,
      account: updated,
      updatedSelf: targetAccount.id === actingAdmin.id,
      message: `${updated.name} (${updated.email}) ${changes.join(' and ')} updated successfully.`
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// System Settings
export async function getSettings(req: Request, res: Response) {
  try {
    let settings = await prisma.systemSetting.findUnique({ where: { id: 'global' } });
    if (!settings) {
      settings = await prisma.systemSetting.create({
        data: {
          id: 'global',
          screenshotInterval: 10,
          idleThreshold: 1,
          retentionDays: 30,
          companyName: 'Improx Group'
        }
      });
    }

    return res.status(200).json({ success: true, settings });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateSettings(req: Request, res: Response) {
  try {
    const { screenshotInterval, idleThreshold, retentionDays, allowEmployeePause, trackDomains, companyName } = req.body;

    const updated = await prisma.systemSetting.upsert({
      where: { id: 'global' },
      update: {
        ...(screenshotInterval !== undefined && { screenshotInterval: parseInt(screenshotInterval, 10) }),
        ...(idleThreshold !== undefined && { idleThreshold: parseInt(idleThreshold, 10) }),
        ...(retentionDays !== undefined && { retentionDays: parseInt(retentionDays, 10) }),
        ...(allowEmployeePause !== undefined && { allowEmployeePause: !!allowEmployeePause }),
        ...(trackDomains !== undefined && { trackDomains: !!trackDomains }),
        ...(companyName && { companyName })
      },
      create: {
        id: 'global',
        screenshotInterval: screenshotInterval ? parseInt(screenshotInterval, 10) : 10,
        idleThreshold: idleThreshold ? parseInt(idleThreshold, 10) : 1,
        retentionDays: retentionDays ? parseInt(retentionDays, 10) : 30,
        companyName: companyName || 'Improx Group'
      }
    });

    return res.status(200).json({ success: true, message: 'Settings updated successfully', settings: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// YouTube Video & Browsing Analytics
export async function getYouTubeAnalytics(req: Request, res: Response) {
  try {
    const { userId, date, startDate, endDate } = req.query as { userId?: string; date?: string; startDate?: string; endDate?: string };
    const { queryDate, startOfDay, endOfDay } = await resolveQueryDateBounds(userId, date, startDate, endDate);

    const whereClause: any = {
      OR: [
        { domain: { contains: 'youtube', mode: 'insensitive' } },
        { windowTitle: { contains: 'YouTube', mode: 'insensitive' } }
      ],
      recordedAt: {
        gte: startOfDay,
        lte: endOfDay
      }
    };

    if (userId) whereClause.userId = userId;

    const ytLogs = await prisma.activityLog.findMany({
      where: whereClause,
      include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: { recordedAt: 'desc' }
    });

    const videoMap: Record<string, { title: string; totalSeconds: number; visitCount: number; lastWatchedAt: Date; users: Set<string> }> = {};

    for (const log of ytLogs) {
      const title = extractYouTubeVideoTitle(log.windowTitle) || 'YouTube Video';
      if (!videoMap[title]) {
        videoMap[title] = {
          title,
          totalSeconds: 0,
          visitCount: 0,
          lastWatchedAt: log.recordedAt,
          users: new Set()
        };
      }
      videoMap[title].totalSeconds += log.durationSeconds || 20;
      videoMap[title].visitCount += 1;
      videoMap[title].users.add(log.user.name);
      if (log.recordedAt > videoMap[title].lastWatchedAt) {
        videoMap[title].lastWatchedAt = log.recordedAt;
      }
    }

    const videos = Object.values(videoMap).map((v) => ({
      title: v.title,
      totalMinutes: Math.round(v.totalSeconds / 60),
      totalHours: parseFloat((v.totalSeconds / 3600).toFixed(2)),
      visitCount: v.visitCount,
      lastWatchedAt: v.lastWatchedAt,
      users: Array.from(v.users)
    })).sort((a, b) => b.totalMinutes - a.totalMinutes);

    return res.status(200).json({ success: true, date: queryDate, totalVideos: videos.length, videos });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Offline Time Management (Admin)
export async function addOfflineTimeAdmin(req: Request, res: Response) {
  try {
    const { userId, date, startTime, endTime, taskName, category, reason } = req.body;

    if (!userId || !date || !startTime || !endTime || !taskName) {
      return res.status(400).json({ success: false, message: 'Missing required offline time parameters' });
    }

    const start = new Date(startTime);
    const end = new Date(endTime);
    const durationMinutes = Math.max(1, Math.round((end.getTime() - start.getTime()) / 60000));
    const durationSeconds = durationMinutes * 60;

    const offlineRecord = await prisma.offlineTime.create({
      data: {
        userId,
        date,
        startTime: start,
        endTime: end,
        durationMinutes,
        taskName,
        category: category || 'WORK',
        reason: reason || null
      }
    });

    // Update or create Attendance
    const existingAtt = await prisma.attendance.findUnique({
      where: { userId_date: { userId, date } }
    });

    if (existingAtt) {
      await prisma.attendance.update({
        where: { id: existingAtt.id },
        data: {
          totalActiveSeconds: { increment: durationSeconds },
          totalWorkSeconds: { increment: durationSeconds }
        }
      });
    } else {
      await prisma.attendance.create({
        data: {
          userId,
          date,
          clockInAt: start,
          clockOutAt: end,
          totalActiveSeconds: durationSeconds,
          totalWorkSeconds: durationSeconds,
          status: 'PRESENT'
        }
      });
    }

    return res.status(201).json({ success: true, message: 'Offline time recorded successfully', offlineTime: offlineRecord });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function deleteOfflineTimeAdmin(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const record = await prisma.offlineTime.findUnique({ where: { id } });
    if (!record) return res.status(404).json({ success: false, message: 'Offline time record not found' });

    const durationSeconds = (record.durationMinutes || 0) * 60;
    await prisma.offlineTime.delete({ where: { id } });

    // Decrement from attendance
    const att = await prisma.attendance.findUnique({
      where: { userId_date: { userId: record.userId, date: record.date } }
    });

    if (att) {
      await prisma.attendance.update({
        where: { id: att.id },
        data: {
          totalActiveSeconds: Math.max(0, att.totalActiveSeconds - durationSeconds),
          totalWorkSeconds: Math.max(0, att.totalWorkSeconds - durationSeconds)
        }
      });
    }

    return res.status(200).json({ success: true, message: 'Offline time record deleted' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getDetailedReports(req: Request, res: Response) {
  try {
    const { userId, date, dateFrom, dateTo } = req.query as { userId?: string; date?: string; dateFrom?: string; dateTo?: string };
    const { queryDate: targetDate, startOfDay, endOfDay, userShift } = await resolveQueryDateBounds(
      userId,
      date,
      dateFrom,
      dateTo
    );

    const whereClause: any = {
      recordedAt: { gte: startOfDay, lte: endOfDay }
    };
    if (userId) whereClause.userId = userId;

    const activities = await prisma.activityLog.findMany({
      where: whereClause,
      include: { user: { select: { id: true, name: true, email: true, shift: true } } },
      orderBy: { recordedAt: 'asc' }
    });

    const offlineRecords = await prisma.offlineTime.findMany({
      where: {
        ...(userId ? { userId } : {}),
        date: targetDate
      },
      include: { user: { select: { id: true, name: true, email: true } } }
    });

    // 1. Detailed Interval Rows
    const detailedRows: any[] = [];

    // Group activity into continuous interval blocks
    let currentBlock: any = null;

    for (const act of activities) {
      const actTime = new Date(act.recordedAt);
      const appTitle = act.appName || act.windowTitle || 'vs code';

      if (
        !currentBlock ||
        currentBlock.userId !== act.userId ||
        currentBlock.taskName !== appTitle ||
        actTime.getTime() - currentBlock.lastTime.getTime() > 10 * 60 * 1000
      ) {
        if (currentBlock) {
          detailedRows.push(buildDetailedReportRow(currentBlock));
        }

        const effectiveShift = userId ? userShift : act.user?.shift;
        currentBlock = {
          id: act.id,
          userId: act.userId,
          userName: act.user.name,
          dateStr: effectiveShift ? getShiftDateString(actTime, effectiveShift) : getCompanyTodayString(actTime),
          taskName: appTitle,
          startTime: actTime,
          lastTime: actTime,
          activeCount: act.isIdle ? 0 : 1,
          totalCount: 1
        };
      } else {
        currentBlock.lastTime = actTime;
        currentBlock.totalCount += 1;
        if (!act.isIdle) currentBlock.activeCount += 1;
      }
    }

    if (currentBlock) {
      detailedRows.push(buildDetailedReportRow(currentBlock));
    }

    // Add Offline entries to detailed rows
    for (const off of offlineRecords) {
      detailedRows.push({
        id: off.id,
        date: off.date,
        employeeName: off.user.name,
        project: 'No project',
        note: `${off.reason} [offline]`,
        from: off.startTime,
        to: off.endTime,
        durationMinutes: off.durationMinutes,
        activityPercent: 100
      });
    }

    // 2. Apps & URLs Donut Dataset
    const appMap: Record<string, number> = {};
    let totalSec = 0;

    for (const act of activities) {
      const name = act.appName || act.domain || 'vs code';
      appMap[name] = (appMap[name] || 0) + act.durationSeconds;
      totalSec += act.durationSeconds;
    }

    const colorPalette = ['#2563eb', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#06b6d4', '#64748b'];

    const appsAndUrls = Object.entries(appMap)
      .map(([name, sec], idx) => {
        const mins = Math.round(sec / 60);
        const percent = totalSec > 0 ? Math.round((sec / totalSec) * 100) : 0;
        return {
          name,
          minutes: mins,
          percentage: percent,
          color: colorPalette[idx % colorPalette.length]
        };
      })
      .sort((a, b) => b.minutes - a.minutes);

    return res.status(200).json({
      success: true,
      detailedRows,
      appsAndUrls,
      totalDurationMinutes: Math.round(totalSec / 60)
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getActivityStream(req: Request, res: Response) {
  try {
    const { userId, date, limit } = req.query as { userId?: string; date?: string; limit?: string };
    const { startOfDay, endOfDay } = await resolveQueryDateBounds(userId, date);

    const whereClause: any = {
      recordedAt: { gte: startOfDay, lte: endOfDay }
    };
    if (userId) {
      whereClause.userId = userId;
    }

    const stream = await prisma.activityLog.findMany({
      where: whereClause,
      include: {
        user: { select: { id: true, name: true, email: true, department: true } }
      },
      orderBy: { recordedAt: 'desc' },
      take: limit ? parseInt(limit, 10) : 300
    });

    return res.status(200).json({ success: true, stream });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// VPS Console — Execute shell commands on the server
const BLOCKED_PATTERNS = [
  /rm\s+-rf\s+\/(?!\S)/,          // rm -rf /
  /mkfs/,                          // format disk
  /dd\s+if=.*of=\/dev/,           // disk write
  />(.*\/etc\/passwd)/,            // overwrite passwd
  /shutdown|reboot|halt|poweroff/, // system off
];

export async function executeConsoleCommand(req: Request, res: Response) {
  try {
    const { command, cwd } = req.body as { command: string; cwd?: string };

    if (!command || typeof command !== 'string' || command.trim() === '') {
      return res.status(400).json({ success: false, stdout: '', stderr: 'No command provided.' });
    }

    const trimmed = command.trim();

    // Block destructive commands
    for (const pattern of BLOCKED_PATTERNS) {
      if (pattern.test(trimmed)) {
        return res.status(403).json({
          success: false,
          stdout: '',
          stderr: `⛔ Blocked: this command matches a restricted pattern and cannot be executed.`
        });
      }
    }

    const workDir = cwd || '/root/improx-monitor';

    const output = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
      exec(trimmed, { cwd: workDir, timeout: 30000, maxBuffer: 1024 * 512 }, (error, stdout, stderr) => {
        resolve({
          stdout: stdout || '',
          stderr: stderr || (error && !stdout ? error.message : ''),
          code: error?.code ?? 0
        });
      });
    });

    return res.status(200).json({
      success: output.code === 0,
      stdout: output.stdout,
      stderr: output.stderr,
      exitCode: output.code
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, stdout: '', stderr: error.message });
  }
}