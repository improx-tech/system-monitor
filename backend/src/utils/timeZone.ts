/**
 * Centralized TimeZone and Date Utility for Improx Monitoring System
 * Default Timezone: Asia/Kolkata (IST = UTC + 5:30)
 */

export const COMPANY_TIMEZONE = process.env.APP_TIMEZONE || 'Asia/Kolkata';

// IST is fixed UTC+05:30 (5 hours, 30 minutes = 330 minutes = 19,800,000 ms)
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const HALF_DAY_MS = 12 * 60 * 60 * 1000;

function parseTimeToMinutes(hourStr: string, minStr: string, mer?: string): number {
  let h = parseInt(hourStr, 10);
  const m = parseInt(minStr, 10);
  if (mer) {
    const upper = mer.toUpperCase();
    if (upper === 'PM' && h < 12) h += 12;
    if (upper === 'AM' && h === 12) h = 0;
  }
  return h * 60 + m;
}

/**
 * Returns true if the employee shift string crosses midnight (e.g., "6:30 PM to 3:30 AM" or "22:00 - 06:00").
 */
export function isNightShift(shift?: string | null): boolean {
  if (!shift) return false;
  if (/night/i.test(shift)) return true;

  const matches = Array.from(shift.matchAll(/(\d{1,2}):(\d{2})\s*(AM|PM)?/gi));
  if (matches.length >= 2) {
    const startMins = parseTimeToMinutes(matches[0][1], matches[0][2], matches[0][3]);
    const endMins = parseTimeToMinutes(matches[1][1], matches[1][2], matches[1][3]);
    return endMins <= startMins;
  }
  return false;
}

/**
 * Returns YYYY-MM-DD string in the company timezone (Asia/Kolkata)
 */
export function getCompanyTodayString(d: Date = new Date()): string {
  // Convert UTC timestamp to IST timestamp
  const istDate = new Date(d.getTime() + IST_OFFSET_MS);
  return istDate.toISOString().split('T')[0];
}

/**
 * Shift-aware workday date (YYYY-MM-DD in IST):
 * - Day shifts use the normal calendar date (00:00 -> 23:59 IST).
 * - Night shifts (e.g. 6:30 PM to 3:30 AM) use a Noon-to-Noon workday (12:00 PM -> 11:59:59 AM next day IST)
 *   so pre-midnight evening hours and post-midnight morning hours stay under the shift start date.
 */
export function getShiftDateString(d: Date = new Date(), shift?: string | null): string {
  if (!isNightShift(shift)) {
    return getCompanyTodayString(d);
  }
  const shifted = new Date(d.getTime() + IST_OFFSET_MS - HALF_DAY_MS);
  return shifted.toISOString().split('T')[0];
}

/**
 * Resolves the effective attendance date when a client queries a date (or defaults to today).
 * Between 12:00 AM and 11:59 AM IST, requesting today's calendar date for a night-shift worker
 * maps cleanly to their ongoing shift start date (yesterday).
 */
export function resolveEffectiveShiftDate(
  requestedDate: string | undefined,
  shift?: string | null,
  asOf: Date = new Date()
): string {
  if (!requestedDate) {
    return getShiftDateString(asOf, shift);
  }
  if (isNightShift(shift) && requestedDate === getCompanyTodayString(asOf)) {
    return getShiftDateString(asOf, shift);
  }
  return requestedDate;
}

/**
 * Given a "YYYY-MM-DD" date string (in Asia/Kolkata timezone),
 * returns the exact UTC Date objects for 00:00:00.000 IST and 23:59:59.999 IST.
 * 
 * Example for 2026-11-23:
 * startOfDay = 2026-11-22T18:30:00.000Z (00:00:00 IST)
 * endOfDay   = 2026-11-23T18:29:59.999Z (23:59:59.999 IST)
 */
export function getDayBounds(dateStr: string): { startOfDay: Date; endOfDay: Date } {
  const parts = dateStr.split('-');
  const year = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10) - 1;
  const day = parseInt(parts[2], 10);

  // UTC midnight for the requested date minus 5.5 hours
  const startOfDayMs = Date.UTC(year, month, day, 0, 0, 0, 0) - IST_OFFSET_MS;
  const endOfDayMs = Date.UTC(year, month, day, 23, 59, 59, 999) - IST_OFFSET_MS;

  return {
    startOfDay: new Date(startOfDayMs),
    endOfDay: new Date(endOfDayMs)
  };
}

/**
 * Shift-aware day bounds:
 * - Day shifts: 00:00:00.000 IST -> 23:59:59.999 IST
 * - Night shifts: 12:00:00.000 PM IST on dateStr -> 11:59:59.999 AM IST on next calendar day
 */
export function getShiftDayBounds(dateStr: string, shift?: string | null): { startOfDay: Date; endOfDay: Date } {
  const { startOfDay, endOfDay } = getDayBounds(dateStr);
  if (!isNightShift(shift)) {
    return { startOfDay, endOfDay };
  }
  return {
    startOfDay: new Date(startOfDay.getTime() + HALF_DAY_MS),
    endOfDay: new Date(endOfDay.getTime() + HALF_DAY_MS)
  };
}

/**
 * Format Date to 12-hour formatted time in company timezone
 * Example: "10:30 am"
 */
export function formatToCompanyTime(d: Date): string {
  try {
    return d.toLocaleTimeString('en-US', {
      timeZone: COMPANY_TIMEZONE,
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    }).toLowerCase();
  } catch (e) {
    const ist = new Date(d.getTime() + IST_OFFSET_MS);
    let h = ist.getUTCHours();
    const m = ist.getUTCMinutes().toString().padStart(2, '0');
    const ampm = h >= 12 ? 'pm' : 'am';
    h = h % 12 || 12;
    return `${h}:${m}${ampm}`;
  }
}

/**
 * Mathematically validates and bounds attendance records against physical wall-clock time.
 * Invariant: totalActiveSeconds + totalIdleSeconds + manualPauseSeconds <= maxAllowedShiftSeconds
 * where maxAllowedShiftSeconds = Math.max(0, Math.floor(((clockOutAt || asOf) - clockInAt) / 1000)).
 *
 * This mathematically guarantees that no matter what delays, retries, sleeps or intervals occur,
 * tracked time CANNOT exceed the physical time elapsed since clock in.
 */
export function sanitizeAttendanceTimes(att: {
  date?: string;
  clockInAt: Date | string;
  clockOutAt?: Date | string | null;
  totalActiveSeconds?: number | null;
  totalIdleSeconds?: number | null;
  manualPauseSeconds?: number | null;
  totalWorkSeconds?: number | null;
  shift?: string | null;
  user?: { shift?: string | null };
}, asOf: Date = new Date(), shift?: string | null) {
  const effectiveShift = shift ?? att.shift ?? att.user?.shift ?? null;
  const clockInMs = new Date(att.clockInAt).getTime();
  let endMs = asOf.getTime();

  if (att.clockOutAt) {
    endMs = new Date(att.clockOutAt).getTime();
  } else if (att.date) {
    const bounds = getShiftDayBounds(att.date, effectiveShift);
    // If shift belongs to a prior workday window and clockOutAt was missing, clamp to that shift's end
    if (bounds.endOfDay.getTime() < endMs) {
      endMs = bounds.endOfDay.getTime();
    }
  }

  // Shift cannot start in the future relative to end time
  const maxAllowedSeconds = Math.max(0, Math.floor((endMs - clockInMs) / 1000));

  let active = Math.max(0, Math.round(att.totalActiveSeconds || 0));
  let idle = Math.max(0, Math.round(att.totalIdleSeconds || 0));
  let pause = Math.max(0, Math.round(att.manualPauseSeconds || 0));

  // 1. Active work cannot exceed total physical elapsed time
  active = Math.min(active, maxAllowedSeconds);

  // 2. Physical Shift Conservation Invariant:
  // Total Shift Elapsed Time = Active Software Time + Break / Away / Idle Time.
  // Any physical time during an active or completed shift where the employee was not actively typing/clicking
  // (e.g. laptop closed, screen locked, PC shut down, away at lunch, disconnected, or paused)
  // is automatically and precisely accounted as Break / Away time.
  const maxRemainingForBreaks = Math.max(0, maxAllowedSeconds - active);
  const combinedBreaks = idle + pause;

  const isOpenTodayShift = !att.clockOutAt && (!att.date || att.date === getShiftDateString(asOf, effectiveShift));

  if (combinedBreaks > maxRemainingForBreaks) {
    if (combinedBreaks > 0) {
      idle = Math.round((idle / combinedBreaks) * maxRemainingForBreaks);
      pause = maxRemainingForBreaks - idle;
    } else {
      idle = 0;
      pause = 0;
    }
  } else if (combinedBreaks < maxRemainingForBreaks) {
    // Unrecorded offline / sleep / away gap:
    // On an actively running today shift, allow a 60s grace buffer for the 30s sampling upload window
    // so live Break/Idle doesn't jitter (3s -> 18s -> 3s) while waiting for the next 30s packet.
    // Once offline/away >= 60s (or once clocked out / past day), credit the full gap automatically.
    const unrecordedGap = maxRemainingForBreaks - combinedBreaks;
    if (!isOpenTodayShift || unrecordedGap >= 60) {
      idle += unrecordedGap;
    }
  }

  const finalBreaks = idle + pause;
  const finalTotalWork = active + finalBreaks;

  return {
    totalActiveSeconds: active,
    totalIdleSeconds: idle,
    manualPauseSeconds: pause,
    combinedBreakSeconds: finalBreaks,
    totalWorkSeconds: finalTotalWork,
    maxAllowedSeconds
  };
}

