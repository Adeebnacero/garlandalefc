import { describe, it, expect } from "vitest";
import { buildTeamSheetHTML, esc } from "./teamSheet.js";

const evil = `<img src=x onerror="alert(1)">`;

describe("esc", () => {
  it("escapes HTML special characters", () => {
    expect(esc(`<a href="x">O'Brien & co</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;O&#39;Brien &amp; co&lt;/a&gt;");
  });
  it("turns null and undefined into an empty string", () => {
    expect(esc(null)).toBe("");
    expect(esc(undefined)).toBe("");
  });
});

describe("buildTeamSheetHTML", () => {
  it("never writes stored values as live HTML", () => {
    const player = { id: "p1", name: `Sam ${evil}`, regNo: evil };
    const match = {
      homeAway: "H", homeTeam: "Garlandale", opponent: evil, venue: evil, refereeName: evil,
      comments: evil, coachName: evil, coachRegNo: evil, captainPlayerId: "p1", leagueName: evil,
    };
    const html = buildTeamSheetHTML(match, [{ slotNo: 1, jerseyNo: evil, player }], [player]);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("still prints ordinary names", () => {
    const player = { id: "p1", name: "Thabo Mokoena", regNo: "R123" };
    const html = buildTeamSheetHTML({ homeAway: "H", homeTeam: "Garlandale", opponent: "Rygersdal" }, [{ slotNo: 1, jerseyNo: 7, player }], [player]);
    expect(html).toContain("Mokoena");
    expect(html).toContain("Rygersdal");
  });
});
