#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

const nodeGyp = readJson(path.join(root, "node_modules", "node-gyp", "package.json"));
const tar = readJson(path.join(root, "node_modules", "tar", "package.json"));
if (!nodeGyp || !tar) {
  console.log("Dependency patch skipped: desktop build dependencies are not installed.");
  process.exit(0);
}
if (nodeGyp.version !== "12.4.0") {
  throw new Error(
    `Unexpected node-gyp version ${nodeGyp.version}; review the tar 8 compatibility patch.`,
  );
}
if (tar.version !== "8.0.2") {
  throw new Error(`Unexpected tar version ${tar.version}; expected 8.0.2.`);
}

const installFile = path.join(root, "node_modules", "node-gyp", "lib", "install.js");
const source = readFileSync(installFile, "utf8");
const patched = `await pipeline(
              res.body,
              // content checksum
              new ShaSum((_, checksum) => {
                const filename = path.basename(release.tarballUrl).trim()
                contentShasums[filename] = checksum
                log.verbose('content checksum', filename, checksum)
              }),
              async (input) => {
                await tar.extract({
                  input,
                  strip: 1,
                  cwd: tarExtractDir,
                  filter: isValid,
                  onwarn
                })
              }
            )`;
if (source.includes(patched)) process.exit(0);

const firstPatch = `const checksum = new ShaSum((_, value) => {
              const filename = path.basename(release.tarballUrl).trim()
              contentShasums[filename] = value
              log.verbose('content checksum', filename, value)
            })
            await tar.extract({
              input: res.body.pipe(checksum),
              strip: 1,
              cwd: tarExtractDir,
              filter: isValid,
              onwarn
            })`;

const unpatched = `await pipeline(
              res.body,
              // content checksum
              new ShaSum((_, checksum) => {
                const filename = path.basename(release.tarballUrl).trim()
                contentShasums[filename] = checksum
                log.verbose('content checksum', filename, checksum)
              }),
              tar.extract({
                strip: 1,
                cwd: tarExtractDir,
                filter: isValid,
                onwarn
              })
            )`;
if (!source.includes(unpatched)) {
  if (!source.includes(firstPatch)) {
    throw new Error("node-gyp install.js no longer matches the tar 8 compatibility patch.");
  }
  writeFileSync(installFile, source.replace(firstPatch, patched));
  console.log("Updated node-gyp 12.4.0 to propagate tar 8 stream failures through pipeline.");
  process.exit(0);
}
writeFileSync(installFile, source.replace(unpatched, patched));
console.log("Patched node-gyp 12.4.0 to stream header downloads through tar 8.");
