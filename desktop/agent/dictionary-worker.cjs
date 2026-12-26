const { parentPort, workerData } = require('node:worker_threads');
const { openDictionary } = require('./dictionary-store.cjs');
const { scanRoot } = require('./dictionary-scan.cjs');
const db = openDictionary(workerData.file);
let running = false;
let again = false;
parentPort.on('message', async (message) => {
  if (message !== 'scan') return;
  if (running) { again = true; return; }
  running = true;
  try {
    do {
      again = false;
      for (const root of db.prepare('SELECT * FROM roots WHERE enabled=1 ORDER BY name').all()) {
        await scanRoot(db, root, count => parentPort.postMessage({ kind: 'progress', rootId: root.id, count }));
      }
    } while (again);
  } catch (error) {
    parentPort.postMessage({ kind: 'error', message: String(error.message) });
  } finally {
    running = false;
    parentPort.postMessage({ kind: 'idle' });
  }
});
