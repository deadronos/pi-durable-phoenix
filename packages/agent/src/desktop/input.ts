const KEYSYM_PART = /^(?:[A-Za-z][A-Za-z0-9_]{0,31}|[0-9]|0x[0-9a-fA-F]{1,4})$/;

export function isValidKeysym(key: string): boolean {
  if (key.length === 0 || key.length > 64) return false;
  const parts = key.split("+");
  if (parts.length > 4) return false;
  return parts.every((part) => KEYSYM_PART.test(part));
}
