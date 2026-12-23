export function normalizeNamedTimeZone(timeZone: string) {
  if (/^[+-]/.test(timeZone)) return timeZone;
  return new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;
}
