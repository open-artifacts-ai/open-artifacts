import { test } from "@playwright/test";
import { purgeBudget } from "../targets";
import { purgeHook } from "./fixtures";
import { drainPeople } from "./purge";

// The full nightly includes this spec. The release gate selects @gate only.
test("sweep T19 people left by runs over two hours old", async () => {
  const budget = purgeBudget();
  test.setTimeout(budget + 5_000);
  await drainPeople(null, purgeHook, budget);
});
