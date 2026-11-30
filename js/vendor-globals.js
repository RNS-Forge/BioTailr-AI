/**
 * BioTailr AI — Bundled Frontend Library Initialization (Zero Runtime CDNs Required).
 * Configures Fabric.js v6 and PDF.js with locally bundled worker & CMaps paths
 * safe for GitHub Pages subpath hosting (`./`).
 */

import * as fabric from 'fabric';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

if (typeof window !== 'undefined') {
  window.fabric = fabric;
  window.pdfjsLib = pdfjsLib;
}

if (pdfjsLib?.GlobalWorkerOptions) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
}

export { fabric, pdfjsLib };
