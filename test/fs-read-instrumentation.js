/**
 * Loaded with node -r before the suite so wrappers are in place before
 * `datauri` captures `fs.promises.readFile`.
 *
 * Records filesystem reads and writes. Optionally retargets one symlink
 * after the first stat/realpath of that symlink, so a check-then-read
 * that looks the path up again observes a different file than the check.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const reads = [];
const writes = [];
global.__fileReads = reads;
global.__fileWrites = writes;

const origReadFile = fs.promises.readFile.bind(fs.promises);
fs.promises.readFile = async function (file, options) {
  const result = await origReadFile(file, options);
  const bytes = Buffer.isBuffer(result) ? Buffer.from(result) : Buffer.from(result);
  reads.push({ path: path.resolve(String(file)), bytes });
  return result;
};

const origReadFileSync = fs.readFileSync;
fs.readFileSync = function (file, options) {
  const result = origReadFileSync.call(fs, file, options);
  if (Buffer.isBuffer(result) || typeof result === 'string') {
    reads.push({
      path: path.resolve(String(file)),
      bytes: Buffer.isBuffer(result) ? Buffer.from(result) : Buffer.from(result),
    });
  }
  return result;
};

const origWriteFileSync = fs.writeFileSync;
fs.writeFileSync = function (file, data, options) {
  let bytes = null;
  if (Buffer.isBuffer(data)) bytes = Buffer.from(data);
  else if (typeof data === 'string') bytes = Buffer.from(data);
  else if (data instanceof Uint8Array) bytes = Buffer.from(data);
  if (bytes && bytes.length < 8 * 1024 * 1024) {
    writes.push({ path: path.resolve(String(file)), bytes });
  }
  return origWriteFileSync.call(fs, file, data, options);
};

let race = null;

function afterCheck(p) {
  if (!race || race.fired) return;
  let resolved;
  try {
    resolved = path.resolve(String(p));
  } catch (err) {
    return;
  }
  if (resolved !== race.linkPath) return;
  race.fired = true;
  try {
    fs.unlinkSync(race.linkPath);
  } catch (err) {
    // The link may already have been replaced.
  }
  fs.symlinkSync(race.secretPath, race.linkPath);
}

function wrapSync(name) {
  const orig = fs[name];
  if (typeof orig !== 'function') return;
  fs[name] = function (p, ...rest) {
    const result = orig.call(fs, p, ...rest);
    afterCheck(p);
    return result;
  };
}

wrapSync('existsSync');
wrapSync('statSync');
wrapSync('lstatSync');
wrapSync('realpathSync');
wrapSync('accessSync');
if (fs.realpathSync && fs.realpathSync.native) {
  const origNative = fs.realpathSync.native;
  fs.realpathSync.native = function (p, ...rest) {
    const result = origNative.call(fs.realpathSync, p, ...rest);
    afterCheck(p);
    return result;
  };
}

for (const name of ['stat', 'lstat', 'realpath', 'access']) {
  const orig = fs.promises[name].bind(fs.promises);
  fs.promises[name] = async function (p, ...rest) {
    const result = await orig(p, ...rest);
    afterCheck(p);
    return result;
  };
}

global.__armSymlinkRace = function (linkPath, secretPath) {
  race = {
    linkPath: path.resolve(linkPath),
    secretPath: path.resolve(secretPath),
    fired: false,
  };
};

global.__symlinkRaceFired = function () {
  return !!(race && race.fired);
};

global.__clearSymlinkRace = function () {
  race = null;
};

global.__resetFileObservations = function () {
  reads.length = 0;
  writes.length = 0;
};
