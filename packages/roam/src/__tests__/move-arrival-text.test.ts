import { describe, expect, it } from "vitest";
import { formatMoveArrivalText } from "../relocate/transfer";

describe("move arrival message", () => {
  it("does not warn that files may differ when the folder is unchanged", () => {
    const text = formatMoveArrivalText("/home/fixture/src/project", "/home/fixture/src/project", "box.fixture.invalid", false);
    expect(text).toContain("Moved to box.fixture.invalid in /home/fixture/src/project.");
    expect(text).not.toContain("destination folder may be empty or contain different files");
    expect(text).toContain("See the box agent instructions");
  });

  it("names the selected folder and warns when it differs from the old one", () => {
    const text = formatMoveArrivalText("/home/fixture/src/project", "/home/fixture/src/roam-0123", "hub.fixture.invalid", true);
    expect(text).toContain("Moved to hub.fixture.invalid in /home/fixture/src/roam-0123.");
    expect(text).toContain("The destination folder may be empty or contain different files.");
    expect(text).not.toContain("See the box agent instructions");
  });
});
