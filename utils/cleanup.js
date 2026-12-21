/**
 * Global Cleanup System
 * Aggressive cleanup to prevent ENOSPC on the 512MB panel box
 */

const fs = require('fs');
const path = require('path');
const { getTempDir, isTempFileActive } = require('./tempManager');
const config = require('../config');

// Run every 1 minute — the 512MB box can hit the disk cap within one
// old interval when a big video pair lands in temp
const CLEANUP_INTERVAL_MS = 1 * 60 * 1000;

// Delete files older than 2 minutes (Baileys enc files should be done by then)
const FILE_AGE_THRESHOLD_MS = 2 * 60 * 1000;

// HARD LIMIT: 100MB — box is 512MB with ~335MB baseline, so temp must stay
// well under ~170MB or the panel kills the process (ENOSPC deadlock:
// dead process can't run its own cleanup)
const SIZE_LIMIT_BYTES = 100 * 1024 * 1024;
const SIZE_TARGET_BYTES = 30 * 1024 * 1024;

// Session directory name (must NEVER be cleaned)
const SESSION_DIR_NAME = config.sessionName || 'session';

// Directories safe to nuke entirely.
// NOTE: `temp` is deliberately NOT here — it is the live work dir. Nuking it
// (or unlinking files younger than FILE_AGE_THRESHOLD_MS) deletes a temp file
// the NEXT send is still uploading → "ENOENT ... unlink '<temp>/videoXXXX'"
// mid-announce. Age-based sweep below handles temp instead.
const NUKEABLE_DIRS = ['.cache', '.npm', 'tmp'];

let cleanupInterval = null;
let cacheNukeInterval = null;

/**
 * Recursively calculate directory size
 */
function getDirSize(dirPath) {
  let total = 0;
  try {
    const files = fs.readdirSync(dirPath);
    for (const file of files) {
      const fp = path.join(dirPath, file);
      try {
        const stats = fs.statSync(fp);
        if (stats.isDirectory()) {
          total += getDirSize(fp);
        } else {
          total += stats.size;
        }
      } catch(e) {}
    }
  } catch(e) {}
  return total;
}

/**
 * Nuke a directory entirely — delete all contents, keep the folder
 */
function nukeDir(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return 0;
    let freed = 0;
    const files = fs.readdirSync(dirPath);
    for (const file of files) {
      const fp = path.join(dirPath, file);
      try {
        const stats = fs.statSync(fp);
        if (stats.isDirectory()) {
          freed += nukeDir(fp);
          try { fs.rmdirSync(fp); } catch(e) {}
        } else {
          freed += stats.size;
          fs.unlinkSync(fp);
        }
      } catch(e) {}
    }
    return freed;
  } catch(e) { return 0; }
}

/**
 * Aggressively clean up ALL temp files
 * Deletes everything in temp except session dir
 * Called after every media send (age-gated) and at boot (force)
 *
 * force=true skips the age gate. ONLY safe at startup: the previous process
 * is dead, so no upload can still be using a file. Without this, orphans
 * from a crashed mid-video send fill the disk and the bot can never boot
 * again to run its own cleanup (ENOSPC deadlock).
 */
function cleanupTempFiles(force = false) {
  try {
    const tempDir = getTempDir();
    if (!fs.existsSync(tempDir)) return;

    const now = Date.now();
    let deletedCount = 0;
    let totalSizeFreed = 0;

    const files = fs.readdirSync(tempDir);

    for (const file of files) {
      const filePath = path.join(tempDir, file);

      try {
        if (isTempFileActive(filePath)) continue;
        const stats = fs.statSync(filePath);
        if (stats.isDirectory()) {
          if (file === SESSION_DIR_NAME || filePath.includes(SESSION_DIR_NAME)) {
            continue;
          }
          // Delete empty subdirs
          try { fs.rmdirSync(filePath); } catch(e) {}
          continue;
        }

        // Only files older than FILE_AGE_THRESHOLD_MS — a younger file may
        // still be mid-upload for the send that started 400ms after the last
        // one finished (cleanup is scheduled 500ms after every media send).
        if (!force && now - stats.mtimeMs < FILE_AGE_THRESHOLD_MS) {
          continue;
        }

        const fileSize = stats.size;
        fs.unlinkSync(filePath);
        deletedCount++;
        totalSizeFreed += fileSize;
      } catch (error) {
        if (!error.message.includes('ENOENT') && !error.message.includes('EBUSY')) {
          // Never swallow this — a silent unlink failure fills the disk and
          // blocks SFTP deploys with "Quota Exceeded"
          console.error(`🧹 cleanup failed for ${file}: ${error.message}`);
        }
      }
    }

    if (deletedCount > 0) {
      const sizeMB = (totalSizeFreed / (1024 * 1024)).toFixed(2);
      console.log(`🧹 Cleanup: Deleted ${deletedCount} temp file(s), freed ${sizeMB} MB${force ? ' (startup force-pass)' : ''}`);
    }
  } catch (error) {
    console.error('Error during cleanup:', error.message);
  }
}

/**
 * Size-based emergency cleanup
 * If temp dir exceeds SIZE_LIMIT_BYTES, nuke everything down to SIZE_TARGET_BYTES
 */
function cleanupBySize() {
  try {
    const tempDir = getTempDir();
    if (!fs.existsSync(tempDir)) return;

    const files = fs.readdirSync(tempDir);
    let totalBytes = 0;
    const fileStats = [];

    const now = Date.now();
    for (const file of files) {
      const filePath = path.join(tempDir, file);
      try {
        if (isTempFileActive(filePath)) continue;
        const stats = fs.statSync(filePath);
        // Age-gate here too: only reclaim files no send can still be using
        if (stats.isFile() && file !== SESSION_DIR_NAME &&
            now - stats.mtimeMs > FILE_AGE_THRESHOLD_MS) {
          totalBytes += stats.size;
          fileStats.push({ path: filePath, size: stats.size, mtime: stats.mtimeMs });
        }
      } catch(e) {}
    }

    if (totalBytes > SIZE_LIMIT_BYTES) {
      console.log(`🚨 Size emergency: temp at ${(totalBytes/(1024*1024)).toFixed(1)}MB, nuking oldest...`);
      fileStats.sort((a, b) => a.mtime - b.mtime);
      let freed = 0;
      for (const f of fileStats) {
        if (totalBytes - freed <= SIZE_TARGET_BYTES) break;
        try { fs.unlinkSync(f.path); freed += f.size; } catch(e) {}
      }
      console.log(`🧹 Size cleanup: freed ${(freed/(1024*1024)).toFixed(1)}MB`);
    }
  } catch(e) {}
}

/**
 * Nuke cache directories (.cache, .npm, temp, tmp)
 * These rebuild automatically — safe to delete
 */
function nukeCacheDirs() {
  const rootDir = path.resolve(__dirname, '..');
  let totalFreed = 0;

  for (const dirName of NUKEABLE_DIRS) {
    const dirPath = path.join(rootDir, dirName);
    if (!fs.existsSync(dirPath)) continue;

    const size = getDirSize(dirPath);
    nukeDir(dirPath);
    totalFreed += size;

    if (size > 0) {
      console.log(`🧹 Nuked ${dirName}/ — freed ${(size / (1024 * 1024)).toFixed(1)}MB`);
    }
  }

  if (totalFreed > 0) {
    console.log(`🧹 Cache nuke total: ${(totalFreed / (1024 * 1024)).toFixed(1)}MB freed`);
  }

  return totalFreed;
}

/**
 * Start the cleanup system
 */
function startCleanup() {
  console.log('🧹 Starting aggressive cleanup system...');

  // Initial cleanup on startup — force: previous process is dead, nothing
  // is in flight, so orphaned mid-send files (even "young" ones) are garbage
  cleanupTempFiles(true);
  cleanupBySize();
  nukeCacheDirs();

  // Periodic cleanup
  cleanupInterval = setInterval(() => {
    cleanupTempFiles();
    cleanupBySize();
  }, CLEANUP_INTERVAL_MS);

  // Cache nuke every 10 minutes (less aggressive)
  cacheNukeInterval = setInterval(() => {
    nukeCacheDirs();
  }, 10 * 60 * 1000);

  console.log(`✅ Cleanup system started (temp: every ${CLEANUP_INTERVAL_MS / 1000 / 60} min, cache: every 10 min, size limit ${SIZE_LIMIT_BYTES / 1024 / 1024}MB)`);
}

/**
 * Stop the cleanup system
 */
function stopCleanup() {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
  }
  if (cacheNukeInterval) {
    clearInterval(cacheNukeInterval);
    cacheNukeInterval = null;
  }
  console.log('🛑 Cleanup system stopped');
}

// Intervals are deliberately NOT cleared on SIGINT/SIGTERM: if the process
// survives the signal (panel restart / soft shutdown), clearing them leaves a
// live bot with no cleanup and temp files pile up until the disk is full.
// The intervals die with the process anyway.

module.exports = {
  cleanupTempFiles,
  cleanupBySize,
  nukeCacheDirs,
  startCleanup,
  stopCleanup
};
