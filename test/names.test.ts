import { describe, expect, it } from "vitest";
import { generateAgentName } from "../src/names.js";

describe("generateAgentName", () => {
  it("returns adjective-animal format", () => {
    const name = generateAgentName(new Set());
    expect(name).toMatch(/^[a-z]+-[a-z]+$/);
  });

  it("avoids existing names", () => {
    // Rigged rng: always picks the first word of each list.
    const name = generateAgentName(new Set(["amber-fox"]), () => 0);
    expect(name).not.toBe("amber-fox");
  });

  it("falls back to a numeric suffix after exhausting retries", () => {
    // All 100 retry attempts collide; deterministic suffix path kicks in.
    const existing = new Set(["amber-fox", "amber-fox-2"]);
    const name = generateAgentName(existing, () => 0);
    expect(name).toBe("amber-fox-3");
  });

  it("two calls with the same rng seed state produce different names when tracked", () => {
    const taken = new Set<string>();
    const a = generateAgentName(taken);
    taken.add(a);
    const b = generateAgentName(taken);
    expect(b).not.toBe(a);
  });
});
