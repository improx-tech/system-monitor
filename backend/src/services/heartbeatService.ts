import { prisma } from '../config/prisma';
import { socketService } from './socketService';
import { sanitizeAttendanceTimes, getCompanyTodayString } from '../utils/timeZone';

export function shouldAutoHealStuckClockout(
  user: { status: string; lastActiveAt: Date | null },
  attendance: { clockOutAt: Date | null } | undefined | null,
  activeWindowCutoff: Date
): boolean {
  if (user.status === 'OFFLINE' || !user.lastActiveAt || !attendance?.clockOutAt) {
    return false;
  }
  const lastActiveMs = user.lastActiveAt.getTime();
  return lastActiveMs >= activeWindowCutoff.getTime() && lastActiveMs > attendance.clockOutAt.getTime();
}

export function startHeartbeatSupervisor() {
  let isRunning = false;

  setInterval(async () => {
    if (isRunning) return;
    isRunning = true;
    try {
      const now = new Date();
      const todayStr = getCompanyTodayString(now);
      const awayThreshold = new Date(Date.now() - 90000); // 90 seconds (4.5 intervals) of no telemetry
      const maxInactivityThreshold = new Date(Date.now() - 4 * 60 * 60 * 1000); // 4 hours

      // 0. Auto-heal: Only reopen a stuck clockOutAt if user is NOT explicitly OFFLINE
      // AND their latest activity happened strictly AFTER clockOutAt.
      const activeWindowCutoff = new Date(Date.now() - 15 * 60 * 1000);
      const candidateUsersWithClockout = await prisma.user.findMany({
        where: {
          isActive: true,
          status: { not: 'OFFLINE' },
          lastActiveAt: { gte: activeWindowCutoff },
          attendances: {
            some: {
              date: todayStr,
              clockOutAt: { not: null }
            }
          }
        },
        select: {
          id: true,
          name: true,
          status: true,
          lastActiveAt: true,
          attendances: {
            where: { date: todayStr },
            select: { clockOutAt: true },
            take: 1
          }
        }
      });

      const activeUsersWithStuckClockout = candidateUsersWithClockout.filter((u) =>
        shouldAutoHealStuckClockout(u, u.attendances[0], activeWindowCutoff)
      );

      for (const u of activeUsersWithStuckClockout) {
        await prisma.attendance.updateMany({
          where: {
            userId: u.id,
            date: todayStr,
            clockOutAt: { not: null }
          },
          data: {
            clockOutAt: null
          }
        });
        await prisma.user.update({
          where: { id: u.id },
          data: { status: 'ONLINE' }
        });
        socketService.broadcastLiveActivity(u.id, {
          status: 'ONLINE',
          lastActiveAt: u.lastActiveAt || now
        });
        console.log(`🟢 [Auto-Heal] Reopened shift and restored ONLINE for active employee: ${u.name}`);
      }

      // 1. Immediately ensure any employee who has clocked out today and is inactive (>90s) is marked OFFLINE
      await prisma.user.updateMany({
        where: {
          isActive: true,
          status: { not: 'OFFLINE' },
          lastActiveAt: { lt: awayThreshold },
          attendances: {
            some: {
              date: todayStr,
              clockOutAt: { not: null }
            },
            none: {
              date: todayStr,
              clockOutAt: null
            }
          }
        },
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

      // 2. Detect users with an OPEN shift who stopped sending telemetry (laptop slept / screen locked)
      const inactiveUsers = await prisma.user.findMany({
        where: {
          isActive: true,
          status: { in: ['ONLINE', 'IDLE'] },
          lastActiveAt: { lt: awayThreshold },
          attendances: {
            some: {
              date: todayStr,
              clockOutAt: null
            }
          }
        },
        select: { id: true, name: true, lastActiveAt: true }
      });

      if (inactiveUsers.length > 0) {
        const inactiveIds = inactiveUsers.map(u => u.id);
        await prisma.user.updateMany({
          where: { id: { in: inactiveIds } },
          data: {
            status: 'PAUSED',
            pauseReason: 'Laptop Sleep / Screen Locked'
          }
        });

        for (const user of inactiveUsers) {
          socketService.broadcastLiveActivity(user.id, {
            status: 'PAUSED',
            pauseReason: 'Laptop Sleep / Screen Locked',
            lastActiveAt: user.lastActiveAt || now
          });
          console.log(`🟡 [Heartbeat] Employee laptop asleep/inactive -> marked PAUSED on Break: ${user.name}`);
        }
      }

      // 2. Broadcast live status for paused users with open shift & auto-clockout if inactive > 4 hours
      const pausedUsersWithOpenShift = await prisma.user.findMany({
        where: {
          isActive: true,
          status: 'PAUSED'
        },
        include: {
          attendances: {
            where: { clockOutAt: null },
            orderBy: { createdAt: 'desc' },
            take: 1
          }
        }
      });

      for (const user of pausedUsersWithOpenShift) {
        const openAtt = user.attendances[0];
        if (openAtt) {
          // If inactive for more than 4 hours, clock out cleanly at lastActiveAt
          if (user.lastActiveAt && user.lastActiveAt < maxInactivityThreshold) {
            await prisma.user.update({
              where: { id: user.id },
              data: { status: 'OFFLINE' }
            });
            await prisma.attendance.update({
              where: { id: openAtt.id },
              data: { clockOutAt: user.lastActiveAt || now }
            });
            socketService.broadcastLiveActivity(user.id, {
              status: 'OFFLINE',
              lastActiveAt: user.lastActiveAt || now
            });
            console.log(`⏰ [Heartbeat] Employee inactive > 4 hours -> Clocked out: ${user.name}`);
          } else {
            // Live broadcast for WebSocket UI without corrupting/double-incrementing DB records
            const sanitized = sanitizeAttendanceTimes({
              date: openAtt.date,
              clockInAt: openAtt.clockInAt,
              clockOutAt: openAtt.clockOutAt,
              totalActiveSeconds: openAtt.totalActiveSeconds,
              totalIdleSeconds: openAtt.totalIdleSeconds,
              manualPauseSeconds: openAtt.manualPauseSeconds || 0
            }, now);

            socketService.broadcastLiveActivity(user.id, {
              status: 'PAUSED',
              pauseReason: user.pauseReason || 'Laptop Sleep Break',
              totalIdleSeconds: sanitized.combinedBreakSeconds,
              lastActiveAt: user.lastActiveAt || now
            });
          }
        }
      }
    } catch (e) {
      // Ignore heartbeat errors
    } finally {
      isRunning = false;
    }
  }, 15000);
}

