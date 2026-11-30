/**
 * BioTailr AI — Web Worker RPC Client with Progress & Task Cancellation.
 */

class PdfWorkerClient {
  constructor() {
    this.worker = null;
    this.seq = 0;
    this.pending = new Map();
  }

  _ensureWorker() {
    if (this.worker) return this.worker;
    this.worker = new Worker(new URL('./pdf-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (event) => {
      const { id, type, result, error, message, percent } = event.data || {};
      const entry = this.pending.get(id);
      if (!entry) return;
      if (type === 'progress') {
        entry.onProgress?.(message, percent);
        return;
      }
      this.pending.delete(id);
      if (type === 'result') entry.resolve(result);
      else {
        const err = new Error(error?.message || 'Worker task failed');
        err.code = error?.code || 'WORKER_ERROR';
        err.name = error?.name || 'Error';
        entry.reject(err);
      }
    };
    this.worker.onerror = (err) => {
      for (const [, entry] of this.pending.entries()) {
        entry.reject(new Error(err?.message || 'PDF Web Worker crashed'));
      }
      this.pending.clear();
      this.terminate();
    };
    return this.worker;
  }

  runTask(action, payload = {}, { onProgress = null, transfer = [], signal = null } = {}) {
    const id = ++this.seq;
    const worker = this._ensureWorker();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      if (signal) {
        if (signal.aborted) {
          this.pending.delete(id);
          reject(new DOMException('Task aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => this.cancelTask(id), { once: true });
      }
      worker.postMessage({ id, action, payload }, transfer);
    });
  }

  cancelTask(targetId) {
    if (!this.worker) return;
    this.worker.postMessage({ id: 0, action: 'cancel', payload: { targetId } });
  }

  terminate() {
    if (this.worker) {
      try { this.worker.terminate(); } catch (e) {}
      this.worker = null;
    }
  }
}

export const pdfWorkerClient = new PdfWorkerClient();
