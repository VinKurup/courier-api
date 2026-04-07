const { join } = require('path');

/**
 * Store Puppeteer's Chrome inside the project so it persists
 * from Render's build phase into the runtime container.
 */
module.exports = {
  cacheDirectory: join(__dirname, '.cache', 'puppeteer'),
};
