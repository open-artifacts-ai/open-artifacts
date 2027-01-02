import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildDesignSystem } from "./build.mjs";

function options(argv) {
  const [command = "check", ...rest] = argv;
  if (!["check", "sync"].includes(command))
    throw new Error("Use check or sync");
  const result = {
    command,
    root: process.cwd(),
    config: ".design-sync/config.json",
  };
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    const value = rest[i + 1];
    if (!value || !["--root", "--config", "--origin", "--state"].includes(key))
      throw new Error(`Invalid option: ${key}`);
    result[key.slice(2)] = value;
  }
  return result;
}

async function response(res, action) {
  let body;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok)
    throw new Error(
      `${action} failed (${res.status}): ${body?.error?.message ?? body?.message ?? "request rejected"}`,
    );
  return body;
}

async function api(origin, token, method, route, body) {
  const res = await fetch(new URL(route, origin), {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return response(res, `${method} ${route}`);
}

function mediaType(name) {
  if (name.endsWith(".html")) return "text/html";
  if (name.endsWith(".css")) return "text/css";
  if (name.endsWith(".json")) return "application/json";
  if (name.endsWith(".svg")) return "image/svg+xml";
  if (name.endsWith(".woff2")) return "font/woff2";
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".jpg")) return "image/jpeg";
  if (name.endsWith(".webp")) return "image/webp";
  throw new Error(`Unsupported output: ${name}`);
}

async function uploadFiles(origin, token, artifactId, files, request, putFile) {
  const refs = {};
  for (const [name, content] of Object.entries(files).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const bytes = Buffer.isBuffer(content)
      ? content
      : Buffer.from(content, "utf8");
    const upload = await request(origin, token, "POST", "/api/v1/uploads", {
      artifactId,
      path: name,
      size: bytes.length,
      contentType: mediaType(name),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    artifactId = upload.artifactId;
    const signed = new URL(upload.url);
    if (signed.origin !== origin || signed.protocol !== "https:")
      throw new Error("Upload URL is outside the selected origin");
    const put = await putFile(signed, {
      method: "PUT",
      body: bytes,
      headers: { "Content-Type": mediaType(name) },
    });
    if (!put.ok) throw new Error(`Upload rejected for ${name} (${put.status})`);
    refs[name] = { uploadId: upload.uploadId };
  }
  return { artifactId, refs };
}

export function sourceDiff(before = {}, after = {}) {
  return {
    added: Object.keys(after)
      .filter((key) => !(key in before))
      .sort(),
    changed: Object.keys(after)
      .filter((key) => key in before && before[key] !== after[key])
      .sort(),
    removed: Object.keys(before)
      .filter((key) => !(key in after))
      .sort(),
  };
}

export async function syncDesignSystem({
  root,
  config,
  origin,
  token,
  state = ".design-sync/artifact.json",
  request = api,
  putFile = fetch,
  stateStore = {
    read: (file) => readFile(file, "utf8"),
    write: (file, value) => writeFile(file, value, { mode: 0o600 }),
  },
}) {
  if (!origin || !/^https:\/\/[^/]+$/.test(origin))
    throw new Error("--origin must be an HTTPS origin without a path");
  if (!token)
    throw new Error(
      "Set OA_TOKEN to a personal access token; its value is never printed",
    );
  const { files, manifest, bundleHash } = await buildDesignSystem(root, config);
  if (!manifest.source.commitSha)
    throw new Error("Sync requires a Git repository with a source commit");
  if (!/^\.design-sync\/artifact(?:\.[a-z0-9-]+)?\.json$/.test(state))
    throw new Error(
      "--state must be .design-sync/artifact.json or a named variant",
    );
  const lockPath = path.join(root, state);
  let lock = null;
  try {
    lock = JSON.parse(await stateStore.read(lockPath));
  } catch (error) {
    if (error.code !== "ENOENT")
      throw new Error("Invalid .design-sync/artifact.json");
  }
  if (
    lock &&
    (lock.origin !== origin || !/^[a-zA-Z0-9]+$/.test(lock.artifactId))
  )
    throw new Error(
      "Existing design-sync artifact belongs to another origin or has an invalid ID",
    );
  const diff = sourceDiff(lock?.sourceFiles, manifest.source.files);
  if (lock) {
    const current = await request(
      origin,
      token,
      "GET",
      `/api/v1/artifacts/${lock.artifactId}`,
    );
    if (current.currentVersion !== lock.version)
      throw new Error(
        `Remote Design System changed from v${lock.version} to v${current.currentVersion}; inspect it before syncing`,
      );
    if (lock.bundleHash === bundleHash)
      return {
        status: "unchanged",
        artifactId: lock.artifactId,
        version: lock.version,
        bundleHash,
        diff,
      };
  }
  const { artifactId, refs } = await uploadFiles(
    origin,
    token,
    lock?.artifactId,
    files,
    request,
    putFile,
  );
  const payload = {
    id: artifactId,
    title: manifest.title,
    description: `Versioned Design System from ${manifest.source.repository}; static HTML/CSS component recipes`,
    entry: "index.html",
    files: refs,
    ...(lock ? { expectedVersion: lock.version } : { visibility: "private" }),
  };
  const published = await request(
    origin,
    token,
    "POST",
    lock ? `/api/v1/artifacts/${artifactId}/versions` : "/api/v1/artifacts",
    payload,
  );
  if (
    !Number.isInteger(published.version) ||
    published.version < 1 ||
    (published.id && published.id !== artifactId)
  )
    throw new Error("Publish returned an invalid artifact ID or version");
  const next = {
    schemaVersion: 1,
    origin,
    artifactId,
    version: published.version,
    bundleHash,
    sourceCommit: manifest.source.commitSha,
    sourceFiles: manifest.source.files,
  };
  await stateStore.write(lockPath, `${JSON.stringify(next, null, 2)}\n`);
  return {
    status: lock ? "updated" : "created",
    ...next,
    diff,
    url: published.url ?? `${origin}/a/${artifactId}`,
  };
}

export async function main(argv) {
  const opts = options(argv);
  const root = path.resolve(opts.root);
  const bundle = await buildDesignSystem(root, opts.config);
  if (opts.command === "check") {
    console.log(
      JSON.stringify(
        {
          status: "ready",
          bundleHash: bundle.bundleHash,
          sourceCommit: bundle.manifest.source.commitSha,
          components: bundle.manifest.components.map((c) => c.id),
          files: Object.keys(bundle.files).length,
        },
        null,
        2,
      ),
    );
    return;
  }
  const result = await syncDesignSystem({
    root,
    config: opts.config,
    origin: opts.origin,
    token: process.env.OA_TOKEN,
    state: opts.state,
  });
  console.log(JSON.stringify(result, null, 2));
}
