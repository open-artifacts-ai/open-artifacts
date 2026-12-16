import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";

const icon = Data.IconFile.from(
  readFileSync(new URL("../packaging/icons/icon.ico", import.meta.url)),
);

// Inspect the embedded resources. ExtractAssociatedIcon can return the shell's
// fallback icon, and an elevated CI account can hide a request for admin.
export function assertWindowsResources(file) {
  const exe = NtExecutable.from(readFileSync(file), { ignoreCert: true });
  const { entries } = NtExecutableResource.from(exe);
  const manifest = entries.find((entry) => entry.type === 24 && entry.id === 1);
  assert(manifest, `Missing application manifest in ${file}`);
  assert.match(
    Buffer.from(manifest.bin).toString(),
    /<requestedExecutionLevel\b[^>]*\blevel="asInvoker"/,
    `Expected asInvoker in ${file}`,
  );
  const [group] = Resource.IconGroupEntry.fromEntries(entries);
  assert(group, `Missing product icon in ${file}`);
  const frames = group.getIconItemsFromEntries(entries);
  assert.equal(frames.length, icon.icons.length, `Wrong icon count in ${file}`);
  for (const { data } of icon.icons) {
    assert(
      frames.some(
        (frame) =>
          frame.isRaw() && Buffer.from(frame.bin).equals(Buffer.from(data.bin)),
      ),
      `Missing ${data.width}px product icon in ${file}`,
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  for (const file of process.argv.slice(2)) assertWindowsResources(file);
}
