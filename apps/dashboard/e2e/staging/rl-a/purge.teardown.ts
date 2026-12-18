import { test } from "@playwright/test";
import { purgeBudget } from "../targets";
import { purgeHook, RUN } from "./fixtures";
import { drainPeople } from "./purge";

// A teardown project can run in full even under --grep @gate. Keep the
// older-than-two-hour sweep in an untagged rl-a spec, outside this project.
test("erase and verify this run's people", {
  tag: "@gate",
}, async () => {
  const budget = purgeBudget();
  test.setTimeout(budget + 5_000);
  await drainPeople(RUN, purgeHook, budget);
});
