'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { parseAcmaAllocationZip, parseNanpaAllocationZip } = require('./public-data-runtime');

try {
  const archive = Buffer.from(workerData.archive.buffer, workerData.archive.byteOffset, workerData.archive.byteLength);
  const parser = workerData.source === 'acma-numbering' ? parseAcmaAllocationZip
    : workerData.source === 'nanpa-numbering' ? parseNanpaAllocationZip : null;
  if (!parser) throw new Error('Unknown allocation archive source.');
  parentPort.postMessage({ parsed: parser(archive) });
} catch (error) {
  parentPort.postMessage({ error: String(error?.message || 'Allocation archive parsing failed.').slice(0, 240) });
} finally {
  parentPort.close();
}
