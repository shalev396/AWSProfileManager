#!/usr/bin/env node
// Writes electron-updater manifests (latest.yml, latest-linux.yml, latest-mac.yml) for the
// Tauri 2.x release assets, so 1.x (Electron) installs update themselves into 2.x.
//
// Usage: node electron-updater-manifests.mjs <version> <assets-dir>
//
// <assets-dir> must hold the 2.x files under the names 1.x expects (electron-builder
// artifactName values): AWS-Profile-Manager-Setup.exe (Tauri NSIS installer),
// AWS-Profile-Manager.AppImage, AWS-Profile-Manager.zip (zipped, signed .app) and optionally
// AWS-Profile-Manager.dmg. A manifest is written for every platform whose file is present.
// Format: the same as electron-builder writes (sha512 = base64 of the SHA-512 digest).
import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const [version, dir] = process.argv.slice(2);
if (!version || !dir || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("Usage: electron-updater-manifests.mjs <version> <assets-dir>");
  process.exit(2);
}

function sha512(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha512");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("base64")));
  });
}

async function entry(name) {
  const file = path.join(dir, name);
  return { url: name, sha512: await sha512(file), size: statSync(file).size };
}

async function write(manifest, names) {
  const present = names.filter((n) => existsSync(path.join(dir, n)));
  if (present.length === 0 || present[0] !== names[0]) {
    console.log(`skip ${manifest}: ${names[0]} not found`);
    return;
  }
  const files = await Promise.all(present.map(entry));
  const lines = [`version: ${version}`, "files:"];
  for (const f of files) {
    lines.push(`  - url: ${f.url}`, `    sha512: ${f.sha512}`, `    size: ${f.size}`);
  }
  lines.push(
    `path: ${files[0].url}`,
    `sha512: ${files[0].sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    "",
  );
  writeFileSync(path.join(dir, manifest), lines.join("\n"));
  console.log(`wrote ${manifest}`);
}

await write("latest.yml", ["AWS-Profile-Manager-Setup.exe"]);
await write("latest-linux.yml", ["AWS-Profile-Manager.AppImage"]);
// Squirrel.Mac installs the zip; the dmg entry is informational (electron-builder lists both).
await write("latest-mac.yml", ["AWS-Profile-Manager.zip", "AWS-Profile-Manager.dmg"]);
