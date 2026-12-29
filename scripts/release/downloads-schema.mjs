export function validateDownloads(downloads) {
  const fail = (message) => { throw new Error(`Invalid downloads.json: ${message}`); };
  if (!downloads || downloads.schema_version !== 1) fail("schema_version must be 1");
  if (typeof downloads.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(downloads.version)) fail("version is invalid");
  if (!["preview", "beta", "canary", "stable"].includes(downloads.channel)) fail("channel is invalid");
  for (const key of ["release_url", "checksums_url", "manifest_url"]) if (typeof downloads[key] !== "string" || !downloads[key].startsWith("https://")) fail(`${key} must use https`);
  if (!Array.isArray(downloads.platforms) || downloads.platforms.length === 0) fail("platforms must be non-empty");
  for (const platform of downloads.platforms) {
    if (!/^[a-f0-9]{64}$/.test(platform.sha256)) fail(`${platform.id} sha256 is invalid`);
    if (!Number.isInteger(platform.size_bytes) || platform.size_bytes <= 0) fail(`${platform.id} size_bytes must be a positive integer`);
    if (!Array.isArray(platform.sources) || platform.sources.length === 0) fail(`${platform.id} sources must be non-empty`);
    const ids = new Set(); const urls = new Set(); let primaryCount = 0;
    for (const source of platform.sources) {
      if (typeof source.id !== "string" || !source.id || ids.has(source.id)) fail(`${platform.id} source ids must be unique`);
      if (typeof source.url !== "string" || !source.url.startsWith("https://") || urls.has(source.url)) fail(`${platform.id} source urls must be unique https URLs`);
      ids.add(source.id); urls.add(source.url); if (source.primary === true) primaryCount += 1;
    }
    if (primaryCount !== 1) fail(`${platform.id} must have exactly one primary source`);
  }
  return downloads;
}
