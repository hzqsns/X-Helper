import { app } from 'electron';
import { join } from 'node:path';
import { registration, userData } from './registration.mjs';

// Only repair a previously approved installation. Registration never grants pairing.
if (process.platform === 'darwin' && app.getPath('userData') === userData) {
  try {
    registration(join(process.resourcesPath, 'bridge'), 'refresh');
  } catch {
    console.warn('Chrome registration unchanged. Check the X-Helper Desktop host installation.');
  }
}
