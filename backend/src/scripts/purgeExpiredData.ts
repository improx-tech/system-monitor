import fs from 'fs';
import path from 'path';
import { prisma } from '../config/prisma';
import { config } from '../config/environment';

/**
 * Purges raw ActivityLog and Screenshot records (plus disk files) older than
 * SystemSetting.retentionDays (default 30 days, safety floor 7 days) so DB and
 * VPS storage stay bounded even at 500+ concurrent employees.
 */
export async function purgeExpiredData() {
  try {
    const settings = await prisma.systemSetting.findUnique({ where: { id: 'global' } });
    const retentionDays = Math.max(7, settings?.retentionDays || 30);
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

    // 1. Delete expired screenshot files on disk and DB rows
    const oldScreens = await prisma.screenshot.findMany({
      where: { takenAt: { lt: cutoff } },
      select: { id: true, filePath: true },
      take: 2000
    });

    for (const s of oldScreens) {
      if (s.filePath && s.filePath.startsWith('/uploads/')) {
        const rel = s.filePath.replace(/^\/uploads\//, '');
        const fullPath = path.join(config.uploadDir, rel);
        if (fs.existsSync(fullPath)) {
          fs.unlink(fullPath, () => {});
        }
      }
    }

    if (oldScreens.length > 0) {
      await prisma.screenshot.deleteMany({
        where: { id: { in: oldScreens.map(s => s.id) } }
      });
    }

    // 2. Delete expired raw telemetry logs (Attendance daily summaries remain preserved)
    const deletedLogs = await prisma.activityLog.deleteMany({
      where: { recordedAt: { lt: cutoff } }
    });

    if (oldScreens.length > 0 || deletedLogs.count > 0) {
      console.log(`🧹 [Retention ${retentionDays}d] Purged ${oldScreens.length} old screenshots and ${deletedLogs.count} activity logs.`);
    }
  } catch (e: any) {
    console.error('Failed to purge expired telemetry data:', e.message);
  }
}
