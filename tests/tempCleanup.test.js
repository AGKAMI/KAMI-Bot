const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const {
  createTempFilePath,
  registerTempFiles,
  unregisterTempFiles,
} = require('../utils/tempManager');
const { cleanupTempFiles, cleanupBySize } = require('../utils/cleanup');

test('global cleanup preserves active temp files beyond the normal age threshold', () => {
  const file = createTempFilePath('active-cleanup-test', 'tmp');
  fs.writeFileSync(file, 'in-use');
  const old = new Date(Date.now() - 10 * 60 * 1000);

  try {
    fs.utimesSync(file, old, old);
    registerTempFiles([file]);

    cleanupTempFiles();
    cleanupBySize();
    assert.equal(fs.existsSync(file), true, 'active temp input must not be unlinked mid-processing');

    unregisterTempFiles([file]);
    cleanupTempFiles();
    assert.equal(fs.existsSync(file), false, 'released stale temp files remain eligible for cleanup');
  } finally {
    unregisterTempFiles([file]);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
});
