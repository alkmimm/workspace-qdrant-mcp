/**
 * The first `max` UTF-16 units of `text`, or one fewer when the cut would split
 * a surrogate pair: half an emoji is not a character, and is sent as U+FFFD.
 */
export function truncateChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  const splitsPair = last >= 0xd800 && last <= 0xdbff;
  return text.slice(0, splitsPair ? max - 1 : max);
}
