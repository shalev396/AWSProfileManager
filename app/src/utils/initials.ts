/** Letters and digits only (any script). */
const lettersAndDigits = (word: string) => word.replace(/[^\p{L}\p{N}]/gu, "");

/**
 * Two-letter avatar text: first letters of the first and last words. Bracketed words such as
 * "(SSO)" and punctuation are ignored, so "Org Admin (SSO)" gives "OA".
 */
export function getAccountInitials(displayName: string, fallback: string): string {
  const s = (displayName || fallback).trim();
  const words = s
    .replace(/[([{][^)\]}]*[)\]}]?/g, " ")
    .split(/\s+/)
    .map(lettersAndDigits)
    .filter(Boolean);
  const first = words[0];
  const last = words[words.length - 1];
  if (first && last && words.length >= 2) {
    return (first.charAt(0) + last.charAt(0)).toUpperCase();
  }
  const only = first ?? lettersAndDigits(s);
  return only ? only.slice(0, 2).toUpperCase() : "?";
}
