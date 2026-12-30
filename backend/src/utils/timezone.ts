/**
 * Timezone utilities for MediTrack
 * Default timezone: Asia/Kolkata
 */

export const DEFAULT_TIMEZONE = 'Asia/Kolkata';

export function isValidTimezone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== 'string') return false;
  try {
    Intl.DateTimeFormat('en-CA', { timeZone: timeZone.trim() });
    return true;
  } catch {
    return false;
  }
}

export function safeTimezone(timeZone?: string | null): string {
  const candidate = (timeZone || '').trim();
  return isValidTimezone(candidate) ? candidate : DEFAULT_TIMEZONE;
}

export function getTodayInTimezone(timeZone = DEFAULT_TIMEZONE): string {
  const tz = safeTimezone(timeZone);
  const now = new Date();
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(now); // Returns 'YYYY-MM-DD'
}

function getZoneOffsetMs(utcMs: number, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false,
  });

  const formattedParts = formatter.formatToParts(new Date(utcMs));
  const p: Record<string, number> = {};
  for (const part of formattedParts) {
    if (part.type !== 'literal') {
      p[part.type] = parseInt(part.value, 10);
    }
  }

  const localH = p.hour === 24 ? 0 : p.hour;
  const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, localH, p.minute, p.second);
  return localAsUtc - utcMs;
}

export function localToUtc(dateStr: string, timeStr: string, timeZone = DEFAULT_TIMEZONE): Date {
  const tz = safeTimezone(timeZone);
  const [year, month, day] = dateStr.split('-').map(Number);
  const parts = timeStr.split(':').map(Number);
  const hour = parts[0] || 0;
  const minute = parts[1] || 0;
  const second = parts[2] || 0;

  const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  // Two-pass offset lookup resolves DST transition boundaries accurately.
  const firstOffset = getZoneOffsetMs(naiveUtc, tz);
  const refinedUtc = naiveUtc - firstOffset;
  const secondOffset = getZoneOffsetMs(refinedUtc, tz);
  return new Date(naiveUtc - secondOffset);
}

export function formatTimeInTimezone(date: Date, timeZone = DEFAULT_TIMEZONE): string {
  const tz = safeTimezone(timeZone);
  return date.toLocaleTimeString('en-US', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

