/**
 * Shared representation and wire formatting for RFC 5545 RDATE values.
 *
 * The calendar table stores the master DTSTART/DTEND.  RDATE is a separate
 * occurrence set, so callers attach these entries through the non-enumerable
 * symbol below instead of leaking storage metadata into JSON API rows.
 */

export const RDATE_ENTRIES = Symbol('calendarRdateEntries');

export function rdateEntriesOf(event) {
  if (Array.isArray(event?.[RDATE_ENTRIES])) return event[RDATE_ENTRIES];
  return Array.isArray(event?.rdates) ? event.rdates : [];
}

export function hasRdateMetadata(event) {
  return Array.isArray(event?.[RDATE_ENTRIES]) || Array.isArray(event?.rdates);
}

export function attachRdateEntries(row, entries = []) {
  const result = { ...row };
  Object.defineProperty(result, RDATE_ENTRIES, {
    value: Array.isArray(entries) ? entries : [],
    enumerable: false,
    configurable: true,
  });
  return result;
}

function hasExplicitOffset(value) {
  return /Z$|[+-]\d{2}:?\d{2}$/.test(String(value ?? ''));
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatUTC(value) {
  const date = new Date(hasExplicitOffset(value) ? value : `${value}Z`);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

function formatLocal(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(value ?? ''));
  if (!match) return null;
  return `${match[1]}${match[2]}${match[3]}T${match[4]}${match[5]}${match[6] ?? '00'}`;
}

function formatWall(value, tzid) {
  if (!tzid || !hasExplicitOffset(value)) return formatLocal(value);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tzid,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, hourCycle: 'h23',
  }).formatToParts(new Date(value));
  const get = (type) => parts.find((part) => part.type === type)?.value;
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = get('hour');
  const minute = get('minute');
  const second = get('second');
  return year && month && day && hour && minute && second
    ? `${year}${month}${day}T${hour}${minute}${second}`
    : null;
}

function dateValue(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ''));
  return match ? `${match[1]}${match[2]}${match[3]}` : null;
}

function valueForEntry(entry, event, feedZone, value) {
  const source = value ?? entry?.start_datetime ?? entry?.recurrence_id;
  if (entry?.is_date ?? entry?.isDate ?? event?.all_day) return dateValue(source);
  if (entry?.tzid) return formatWall(source, entry.tzid);
  if (hasExplicitOffset(source)) return formatUTC(source);
  // Floating RDATE values follow the same household anchoring as DTSTART.
  // `feedZone` is only a wire parameter; the stored value remains untouched.
  if (feedZone) return formatLocal(source);
  return formatLocal(source);
}

/**
 * Returns patchICSEvent-compatible `{ value, params }` entries.  Values with
 * `is_period` use the absolute `start/end` form; duration-form PERIODs are not
 * created by Yuvomi because their DST semantics cannot be represented by the
 * current event-duration model without guessing.
 */
export function rdateFieldsForEvent(event, feedZone = null) {
  return rdateEntriesOf(event).flatMap((entry) => {
    const value = valueForEntry(entry, event, feedZone);
    if (!value) return [];
    const isPeriod = entry.is_period ?? entry.isPeriod;
    const isDate = entry.is_date ?? entry.isDate;
    const source = entry.start_datetime ?? entry.recurrence_id;
    const wireTzid = entry.tzid || (!isDate && feedZone && !hasExplicitOffset(source) ? feedZone : null);
    const params = isPeriod
      ? `;VALUE=PERIOD${wireTzid ? `;TZID=${wireTzid}` : ''}`
      : isDate || event?.all_day
        ? ';VALUE=DATE'
        : (wireTzid ? `;TZID=${wireTzid}` : '');
    let wireValue = value;
    if (isPeriod) {
      const end = valueForEntry({ ...entry, is_period: false }, event, feedZone, entry.end_datetime);
      if (!end) return [];
      wireValue = `${value}/${end}`;
    }
    return [{ value: wireValue, params }];
  });
}

export function rdateLinesForEvent(event, feedZone = null) {
  return rdateFieldsForEvent(event, feedZone)
    .map(({ value, params }) => `RDATE${params}:${value}`);
}
