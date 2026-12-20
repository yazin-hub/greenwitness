export function canonicalZone(zone: string): string | undefined {
  // Intl also accepts numeric UTC offsets, which are not IANA zone names.
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/u.test(zone)) return undefined;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions()
      .timeZone;
  } catch {
    return undefined;
  }
}
