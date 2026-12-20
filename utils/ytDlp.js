'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');

const REPO_YTDLP_PATH = path.resolve(__dirname, '../bin/yt-dlp');
const LEGACY_YTDLP_PATH = '/home/container/.local/bin/yt-dlp';

/** Resolve yt-dlp across panel, container, and local development installs. */
function resolveYtDlpPath({
  envPath = process.env.YT_DLP_PATH,
  configuredPath = config.ytDlpPath,
  repoPath = REPO_YTDLP_PATH,
  legacyPath = LEGACY_YTDLP_PATH,
  exists = fs.existsSync,
} = {}) {
  for (const candidate of [envPath, configuredPath, repoPath, legacyPath]) {
    if (candidate && exists(candidate)) return candidate;
  }
  // Let execFile resolve an executable installed on PATH.
  return 'yt-dlp';
}

module.exports = { resolveYtDlpPath, REPO_YTDLP_PATH, LEGACY_YTDLP_PATH };
