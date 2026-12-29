type Zone = string | null | undefined;
type Run = { status: string; plannedStart?: string | null; actualStart?: string | null; completedAt?: string | null };

function startLabel(value: string | null | undefined, timeZone: Zone, now: Date, actual: boolean) {
  if (!value || !timeZone || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const start = new Date(value);
  if (!Number.isFinite(start.getTime()) || (actual && start > now)) return null;
  try {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const when = new Intl.DateTimeFormat('en-US', {
      timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    }).format(start);
    // Date order varies by browser even with a fixed locale. Compare fleet
    // calendar days as ordinals without parsing a localized date string.
    const calendarDay = (date: Date) => {
      const parts = Object.fromEntries(day.formatToParts(date).map(part => [part.type, part.value]));
      return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / 86_400_000;
    };
    const currentDay = calendarDay(now);
    const startDay = calendarDay(start);
    if (actual) {
      const period = startDay === currentDay ? 'Today · ' :
        startDay === currentDay - 1 ? 'Overnight · ' : '';
      return `${period}Started ${when}`;
    }
    return `${startDay === currentDay ? 'Today · ' : start > now ? 'Upcoming · ' : ''}Planned start: ${when}`;
  } catch {
    return null;
  }
}

export function driverAssignmentTime(plannedStart: string | null | undefined, timeZone: Zone, now: Date) {
  return startLabel(plannedStart, timeZone, now, false);
}

export function driverRunTime(run: Run, timeZone: Zone, now: Date) {
  const started = run.status === 'in_progress' && !run.completedAt
    ? startLabel(run.actualStart, timeZone, now, true) : null;
  return started ?? driverAssignmentTime(run.plannedStart, timeZone, now);
}

export function lastAssignmentCheck(timestamp: number, timeZone: Zone) {
  const format = (zone: string) => new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(timestamp);
  try { return format(timeZone || 'UTC'); } catch { return format('UTC'); }
}
