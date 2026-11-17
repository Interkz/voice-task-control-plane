import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runScenarios } from "../src/replay.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("all preregistered voice reliability scenarios pass", async () => {
  const results = await runScenarios(join(here, "..", "fixtures", "scenarios.json"));
  assert.equal(results.length, 10);
  assert.deepEqual(
    results.filter((result) => !result.passed).map((result) => ({ id: result.id, failures: result.failures })),
    [],
  );
});
