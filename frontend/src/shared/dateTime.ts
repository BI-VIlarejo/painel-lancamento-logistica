/** Converte timestamps ISO vindos em UTC (com ou sem sufixo Z) para Date local correto. */
export function parseUtcTimestamp(value: string): Date {
  const trimmed = value.trim();
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  return new Date(hasTimezone ? trimmed : `${trimmed}Z`);
}
