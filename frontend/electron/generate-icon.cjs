const fs = require('fs');
const path = require('path');

const resourcesDir = path.resolve(__dirname, 'resources');
const iconPngPath = path.join(resourcesDir, 'icon.png');

const base64Icon =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAABFElEQVR4nO3RMQ0AAAzAMP2/9HIwYhcCSrqSJOuvfAFnAbj8AAAAAAIBnjkABBgAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAQAAAPwGIAABBgAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAgAAAEAAAAQAAAPwGAAD//59xAAEFANJ/AAAAAElFTkSuQmCC';

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function generateIcon() {
  ensureDir(resourcesDir);
  // Committed artwork wins: only backfill what is missing.
  if (!fs.existsSync(iconPngPath)) {
    const buffer = Buffer.from(base64Icon, 'base64');
    fs.writeFileSync(iconPngPath, buffer);
  }
}

generateIcon();
