#!/usr/bin/env node
// Writes latest.json for Tauri's updater (2.x -> 2.x updates) from the signed release assets.
//
// Usage: node tauri-latest-json.mjs <version> <assets-dir> <download-base-url>
//
// <assets-dir> holds the bundles under their release names, each with the .sig file Tauri wrote
// next to it (bundle.createUpdaterArtifacts): AWS-Profile-Manager-Setup.exe (NSIS),
// AWS-Profile-Manager.AppImage, AWS-Profile-Manager.app.tar.gz (universal macOS app). Renaming a
// bundle does not invalidate its signature: it covers the file's bytes only.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [version, dir, base] = process.argv.slice(2);
if (!version || !dir || !base || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("Usage: tauri-latest-json.mjs <version> <assets-dir> <download-base-url>");
  process.exit(2);
}

const targets = [
  ["windows-x86_64", "AWS-Profile-Manager-Setup.exe"],
  ["linux-x86_64", "AWS-Profile-Manager.AppImage"],
  ["darwin-x86_64", "AWS-Profile-Manager.app.tar.gz"],
  ["darwin-aarch64", "AWS-Profile-Manager.app.tar.gz"],
];

const platforms = {};
for (const [platform, name] of targets) {
  const sig = path.join(dir, `${name}.sig`);
  if (!existsSync(path.join(dir, name)) || !existsSync(sig)) {
    console.log(`skip ${platform}: ${name} or its .sig not found`);
    continue;
  }
  platforms[platform] = {
    signature: readFileSync(sig, "utf8").trim(),
    url: `${base.replace(/\/$/, "")}/${name}`,
  };
}

if (Object.keys(platforms).length === 0) {
  console.log("::warning::No updater signatures found: latest.json not written (is TAURI_SIGNING_PRIVATE_KEY set?)");
  process.exit(0);
}

const manifest = {
  version,
  notes: `See https://github.com/shalev396/AWSProfileManager/releases/tag/v${version}`,
  pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  platforms,
};
writeFileSync(path.join(dir, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`latest.json: ${Object.keys(platforms).join(", ")}`);
