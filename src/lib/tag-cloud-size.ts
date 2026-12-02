/** Smallest tag-cloud label. A count of 1 stays at this readable floor. */
export const TAG_CLOUD_MIN_FONT_PX = 12;

/** Largest tag-cloud label. Shared by every count at or above the cap. */
export const TAG_CLOUD_MAX_FONT_PX = 70;

/**
 * Article count where the label reaches the maximum size.
 * 800 sits just above the current largest tag so that tag is near the ceiling,
 * and a much larger count cannot grow past {@link TAG_CLOUD_MAX_FONT_PX}.
 */
export const TAG_CLOUD_COUNT_CAP = 800;

const fontSpan = TAG_CLOUD_MAX_FONT_PX - TAG_CLOUD_MIN_FONT_PX;
const countSpan = Math.sqrt(TAG_CLOUD_COUNT_CAP) - 1;

/**
 * Pixel size for one tag-cloud label.
 *
 * Square root of the article count, mapped from count 1 at 12px to count 800 at 70px:
 *
 *   round(12 + (70 - 12) * (sqrt(count) - 1) / (sqrt(800) - 1))
 *
 * Non-finite counts, and counts of 1 or below, stay at 12px.
 * Counts of 800 and above stay at 70px.
 * A log scale flattens the same 150–650 band this mapping keeps apart.
 */
export function tagCloudFontSize(count: number): number {
  if (!Number.isFinite(count) || count <= 1) return TAG_CLOUD_MIN_FONT_PX;
  if (count >= TAG_CLOUD_COUNT_CAP) return TAG_CLOUD_MAX_FONT_PX;
  const progress = (Math.sqrt(count) - 1) / countSpan;
  return Math.round(TAG_CLOUD_MIN_FONT_PX + fontSpan * progress);
}
