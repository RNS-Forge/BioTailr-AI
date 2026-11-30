/**
 * BioTailr AI — On-Demand Local Browser AI Engine (Transformers.js WebGPU / WASM).
 * Downloads optional open-source models strictly on demand and caches in browser storage.
 * Core PDF inspection, reconstruction, OCR, editing, validation & export work 100% without AI.
 */

const LOCAL_MODEL_ID = 'Xenova/LaMini-Flan-T5-77M';

const engineState = {
  status: 'idle', // idle | loading | ready | error
  device: 'wasm',
  progressPct: 0,
  statusText: 'On-demand local model not loaded (fast rule engine active)',
  pipelineInstance: null,
  modelId: LOCAL_MODEL_ID,
};

export function detectDeviceCapabilities() {
  const hasWebGpu = typeof navigator !== 'undefined' && Boolean(navigator.gpu);
  const deviceMemoryGb = typeof navigator !== 'undefined' && navigator.deviceMemory ? navigator.deviceMemory : 4;
  const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 2;
  return {
    webgpu: hasWebGpu,
    wasm: typeof WebAssembly !== 'undefined',
    deviceMemoryGb,
    cores,
    recommendedDevice: hasWebGpu && deviceMemoryGb >= 4 ? 'webgpu' : 'wasm',
  };
}

export function getLocalAiStatus() {
  return {
    status: engineState.status,
    device: engineState.device,
    progressPct: engineState.progressPct,
    statusText: engineState.statusText,
    modelId: engineState.modelId,
    capabilities: detectDeviceCapabilities(),
  };
}

export async function initLocalAiModel(onProgress = () => {}) {
  if (engineState.pipelineInstance) return engineState.pipelineInstance;
  if (engineState.status === 'loading') {
    throw new Error('Local AI model download already in progress.');
  }

  const caps = detectDeviceCapabilities();
  engineState.status = 'loading';
  engineState.device = caps.recommendedDevice;
  engineState.progressPct = 2;
  engineState.statusText = `Initializing Transformers.js (${engineState.device.toUpperCase()})...`;
  onProgress(getLocalAiStatus());

  try {
    const { pipeline, env } = await import('@huggingface/transformers');
    env.allowLocalModels = false;
    env.useBrowserCache = true;

    const pipe = await pipeline('text2text-generation', LOCAL_MODEL_ID, {
      device: engineState.device === 'webgpu' ? 'webgpu' : 'wasm',
      progress_callback: (info) => {
        if (!info) return;
        if (typeof info.progress === 'number') {
          engineState.progressPct = Math.max(5, Math.min(99, Math.round(info.progress)));
        }
        if (info.status === 'downloading' || info.status === 'progress') {
          engineState.statusText = `Downloading ${info.file || 'model weights'} (${engineState.progressPct}%)...`;
        } else if (info.status === 'loading' || info.status === 'init') {
          engineState.statusText = `Loading ${LOCAL_MODEL_ID} into ${engineState.device.toUpperCase()}...`;
        }
        onProgress(getLocalAiStatus());
      },
    });

    engineState.pipelineInstance = pipe;
    engineState.status = 'ready';
    engineState.progressPct = 100;
    engineState.statusText = `Ready (${LOCAL_MODEL_ID} · ${engineState.device.toUpperCase()} cached locally)`;
    onProgress(getLocalAiStatus());
    return pipe;
  } catch (err) {
    // Retry on WASM if WebGPU failed
    if (engineState.device === 'webgpu') {
      engineState.device = 'wasm';
      engineState.status = 'idle';
      return initLocalAiModel(onProgress);
    }
    engineState.status = 'error';
    engineState.statusText = `Local model unavailable (${err.message || err}); using offline deterministic enhancer.`;
    onProgress(getLocalAiStatus());
    throw err;
  }
}

export async function runLocalMagicTransform(text, mode = 'improve') {
  const input = (text || '').trim();
  if (!input) return '';

  const instructionMap = {
    improve: `Rewrite cleanly for an executive resume preserving facts and numbers: ${input}`,
    shorten: `Make this concise in one crisp sentence preserving key facts: ${input}`,
    metrics: `Strengthen action verb and highlight quantifiable impact without inventing false numbers: ${input}`,
    ocr_fix: `Fix OCR spacing and punctuation errors without changing meaning: ${input}`,
    summarize: `Summarize in 2 concise bullet points: ${input}`,
  };
  const prompt = instructionMap[mode] || instructionMap.improve;

  if (engineState.pipelineInstance) {
    try {
      const out = await engineState.pipelineInstance(prompt, {
        max_new_tokens: 140,
        do_sample: false,
      });
      const generated = out?.[0]?.generated_text?.trim();
      if (generated && generated.length >= 6) return generated;
    } catch (e) {
      console.warn('[LocalAI] Inference fallback:', e.message || e);
    }
  }

  // Deterministic offline fallback when optional transformer weights aren't loaded
  if (mode === 'ocr_fix') {
    return input
      .replace(/\s+([,.;:!?])/g, '$1')
      .replace(/([,;:])([^\s\d/])/g, '$1 $2')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }
  if (mode === 'shorten') {
    const words = input.split(/\s+/);
    if (words.length <= 14) return input;
    return words.slice(0, Math.max(10, Math.round(words.length * 0.68))).join(' ').replace(/[,;:\-]+$/, '') + '.';
  }
  if (mode === 'uppercase') return input.toUpperCase();
  if (mode === 'metrics' && !/^[A-Z][a-z]+ed\b/.test(input)) {
    return `Engineered and delivered ${input.charAt(0).toLowerCase()}${input.slice(1)}`;
  }
  return input.charAt(0).toUpperCase() + input.slice(1);
}
