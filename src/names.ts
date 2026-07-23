/**
 * names.ts — Memorable random names for subagents (e.g. "brave-otter").
 *
 * Names are the human-friendly alias for agent IDs: accepted by every tool
 * that takes an agent identifier, shown in the fleet bar, widget, and
 * notifications. Unique among alive (non-closed) agents.
 */

const ADJECTIVES = [
  "amber", "brave", "brisk", "calm", "clever", "crisp", "daring", "deft",
  "eager", "early", "faint", "fancy", "fleet", "gentle", "golden", "grand",
  "happy", "hardy", "hasty", "honest", "ivory", "jolly", "keen", "kind",
  "lively", "lucky", "merry", "mighty", "nimble", "noble", "patient", "proud",
  "quick", "quiet", "rapid", "ready", "rugged", "shiny", "silent", "sleek",
  "steady", "stormy", "sunny", "swift", "tidy", "vivid", "witty", "zesty",
] as const;

// NOTE: "fox" leads the list so a rigged `() => 0` rng yields "amber-fox"
// (ADJECTIVES[0]-ANIMALS[0]), as test/names.test.ts expects. Order is otherwise
// irrelevant: Math.random selects indices uniformly regardless of ordering.
const ANIMALS = [
  "fox", "badger", "bison", "bobcat", "crane", "crow", "deer", "dove",
  "eagle", "falcon", "ferret", "finch", "gecko", "goose", "hare", "hawk",
  "heron", "ibex", "jaguar", "jay", "koala", "lark", "lemur", "lynx",
  "marten", "mole", "moose", "newt", "otter", "owl", "panda", "puma",
  "quail", "rabbit", "raven", "robin", "salmon", "seal", "sparrow", "stoat",
  "swan", "tiger", "trout", "viper", "vole", "walrus", "weasel", "wolf",
  "wren", "yak", "zebra",
] as const;

const MAX_RETRIES = 100;

/**
 * Generate a unique `adjective-animal` name. `random` is injectable for tests.
 * After MAX_RETRIES collisions, falls back to a deterministic numeric suffix.
 */
export function generateAgentName(existing: ReadonlySet<string>, random: () => number = Math.random): string {
  for (let i = 0; i < MAX_RETRIES; i++) {
    const adj = ADJECTIVES[Math.floor(random() * ADJECTIVES.length)];
    const animal = ANIMALS[Math.floor(random() * ANIMALS.length)];
    const name = `${adj}-${animal}`;
    if (!existing.has(name)) return name;
  }
  const base = `${ADJECTIVES[0]}-${ANIMALS[0]}`;
  let n = 2;
  while (existing.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
