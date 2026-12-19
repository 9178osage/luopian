#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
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

const tempPackagePath = path.join(root, "node_modules", "temp", "package.json");
const temp = readJson(tempPackagePath);
if (!temp) {
  console.log("Dependency patch skipped: desktop build dependencies are not installed.");
  process.exit(0);
}

let rimraf;
try {
  const tempRequire = createRequire(tempPackagePath);
  rimraf = tempRequire("rimraf/package.json");
} catch (error) {
  if (error.code === "MODULE_NOT_FOUND" || error.code === "ENOENT") {
    console.log("Dependency patch skipped: desktop build dependencies are not installed.");
    process.exit(0);
  }
  throw error;
}

if (temp.version !== "0.9.4") {
  throw new Error(
    `Unexpected temp version ${temp.version}; review the rimraf 6 compatibility patch.`,
  );
}
if (rimraf.version !== "6.1.5") {
  throw new Error(`Unexpected rimraf version ${rimraf.version}; expected 6.1.5.`);
}

const tempFile = path.join(root, "node_modules", "temp", "lib", "temp.js");
const source = readFileSync(tempFile, "utf8");
const patched = `let rimrafModule = require('rimraf');
let mkdirp     = require('mkdirp');
let osTmpdir   = require('os').tmpdir();

const rimrafOptions = (options) => {
  if (!options || typeof options !== 'object') return undefined;
  const { maxBusyTries, ...rest } = options;
  return maxBusyTries === undefined ? rest : { ...rest, maxRetries: maxBusyTries };
};
const rimraf = (target, options, callback) => {
  if (typeof options === 'function') {
    callback = options;
    options = undefined;
  }
  rimrafModule.rimraf(target, rimrafOptions(options)).then(
    () => callback(null),
    (err) => callback(err),
  );
};
const rimrafSync = (target, options) => rimrafModule.rimrafSync(target, rimrafOptions(options));`;

if (source.includes(patched)) process.exit(0);

const unpatched = `let rimraf     = require('rimraf');
let mkdirp     = require('mkdirp');
let osTmpdir   = require('os').tmpdir();

const rimrafSync = rimraf.sync;`;

if (!source.includes(unpatched)) {
  throw new Error("temp/lib/temp.js no longer matches the rimraf 6 compatibility patch.");
}

writeFileSync(tempFile, source.replace(unpatched, patched));
console.log("Patched temp 0.9.4 to call rimraf 6 promise and sync APIs.");
