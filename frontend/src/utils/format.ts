export function formatSecondsToTime(seconds: number): string {
  if (!seconds || seconds <= 0) return '0s';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  if (hrs > 0) {
    return `${hrs}h ${mins}m ${secs}s`;
  }
  if (mins > 0) {
    return `${mins}m ${secs}s`;
  }
  return `${secs}s`;
}

export function formatHoursToTime(hoursDecimal: number): string {
  if (!hoursDecimal || hoursDecimal <= 0) return '0s';
  const totalSeconds = Math.round(hoursDecimal * 3600);
  return formatSecondsToTime(totalSeconds);
}

export function getTodayLocalDateString(d: Date = new Date()): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getStatusSortPriority(status?: string | null): number {
  const upper = String(status || '').toUpperCase();
  if (upper === 'ONLINE' || upper === 'WORKING') return 0;
  if (upper === 'PAUSED') return 1;
  if (upper === 'IDLE') return 2;
  return 3; // OFFLINE
}

export function sortEmployeesByStatus<T extends { status?: string | null; name: string }>(list: T[]): T[] {
  return [...list].sort((a, b) => {
    const rankDiff = getStatusSortPriority(a.status) - getStatusSortPriority(b.status);
    if (rankDiff !== 0) return rankDiff;
    return a.name.localeCompare(b.name);
  });
}