import { expect, it } from "vitest";
import { statusAge } from "../age.js";

it.each([
  [-1000, "just now", 60_000],
  [59_999, "just now", 60_000],
  [60_000, "1m ago", 120_000],
  [3_600_000, "1h ago", 7_200_000],
  [86_400_000, "1d ago", 172_800_000],
])("labels an age of %i ms and gives the next redraw boundary", (elapsed, label, boundary) => {
  const publishedAt = 123_456;
  expect(statusAge(publishedAt, publishedAt + elapsed)).toEqual({ label, nextAt: publishedAt + boundary });
});
