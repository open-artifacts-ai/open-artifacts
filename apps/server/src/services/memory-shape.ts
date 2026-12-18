import { ApiError } from "../http/errors.js";

const MEMORY_FILE = "memory.md";

export const memoryShapeRefusal = () =>
  new ApiError(
    "memory_folder",
    "A memory page is one memory.md file, markdown only, with no live data, viewer or storage. Write one markdown memory.md file and leave capabilities off.",
  );

/** A write to a sealed page: exactly one memory.md, markdown, entry memory.md. */
export function refuseMemoryShape(v: {
  format: string;
  entry: string;
  paths: readonly string[];
}): void {
  if (
    v.format !== "markdown" ||
    v.entry !== MEMORY_FILE ||
    v.paths.length !== 1 ||
    v.paths[0] !== MEMORY_FILE
  )
    throw memoryShapeRefusal();
}

/** A sealed page's capabilities stay off: any of db, viewer, storage or agent turned on is refused. */
export function refuseMemoryCaps(
  caps: Record<string, unknown> | undefined,
): void {
  if (
    caps &&
    (caps.db === true ||
      caps.viewer === true ||
      caps.storage === true ||
      caps.agent === true)
  )
    throw memoryShapeRefusal();
}
