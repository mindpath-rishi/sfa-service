/**
 * Escape user input before using it in a RegExp / $regex.
 * Prevents invalid-pattern crashes and ReDoS from search text.
 */
export const escapeRegex = (value: string): string =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
