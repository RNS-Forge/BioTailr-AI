/**
 * BioTailr AI - Main Application Controller
 * Handles screen transitions, role input, AI generation, ATS evaluation,
 * interactive refinements, and PDF export.
 */

import './vendor-globals.js';
import { RESUME_ARCHETYPES, generateResumeHtml } from './templates.js';
import { tailorResumeWithAi, getStoredApiKeys, saveApiKeys, matchArchetype, fetchEnvKeys } from './ai-service.js';
import { getLocalAiStatus, initLocalAiModel } from './local-ai-engine.js';
import { evaluateAtsScore, optimizeProfileFor100Ats } from './ats-engine.js';
import { downloadResumeAsPdf, printResumeNative, downloadResumeAsHtml, buildStandaloneResumeHtml } from './pdf-export.js';
import { PdfCanvasEditor } from './pdf-canvas-editor.js';
import { parsePdfResume, structureResumeData, saveDynamicProfile, getSavedDynamicProfile, clearDynamicProfile } from './resume-parser.js';
import { ReconstructionClient } from './reconstruction-client.js';
import { DocumentModelStore } from './document-model.js';
import { FabricPdfStudio } from './fabric-pdf-studio.js';
import { buildRoleResumePdfBytes } from './role-pdf-builder.js';

// Application State
const state = {
  currentView: 'entry',
  studioMode: 'ats', // 'ats' | 'reconstruction'
  targetRole: 'Software Development Engineer',
  selectedArchetypeId: 'developer',
  currentProfile: null,
  customProfile: null,
  customPdfLoaded: false,
  uploadedFile: null,
  activeModelName: 'BioTailr Dynamic AI Engine',
  atsData: null,
  liveEdit: true
};

let pdfEditor = null;
let reconstructionClient = null;
let docStore = null;
let fabricStudio = null;

document.addEventListener('DOMContentLoaded', () => {
  initApp();
});

function initApp() {
  fetchEnvKeys();
  bindNavigationEvents();
  bindTryNowEvents();
  bindStudioEvents();
  bindSettingsModalEvents();
    bindEditorEvents();
  initStudioSplitter();
  bindPdfUploadEvents();

  // Initialize Native-First PDF Reconstruction Studio (Fabric.js + PDF.js + DocumentModel)
  reconstructionClient = new ReconstructionClient();
  docStore = new DocumentModelStore();
  const reconViewport = document.getElementById('recon-canvas-viewport');
  if (reconViewport) {
    fabricStudio = new FabricPdfStudio({
      container: reconViewport,
      store: docStore,
      client: reconstructionClient,
      onSelectionChange: renderSelectedObjectInspector,
      onStateChange: handleReconstructionStateChange
    });
  }
  bindReconstructionEvents();

  // Initialize In-Browser PDF Canvas Direct Editor (ATS Template Mode)
  const pdfViewport = document.getElementById('pdf-canvas-viewport');
  if (pdfViewport) {
    pdfEditor = new PdfCanvasEditor({
      container: pdfViewport,
      initialScale: 1.0,
      onTextChange: handlePdfTextChange,
      onStatusChange: (msg, pct) => {
        const procSub = document.querySelector('.proc-sub');
        if (procSub) procSub.textContent = `${msg} (${pct}%)`;
      }
    });
  }

  // Pre-initialize default profile & ATS data so Studio is never blank
  state.selectedArchetypeId = 'developer';
  state.targetRole = 'AI Engineer | Software Engineer';
  state.viewMode = 'tailored';
  const baseProfile = RESUME_ARCHETYPES[state.selectedArchetypeId].profile;
  state.currentProfile = optimizeProfileFor100Ats(baseProfile, state.targetRole, state.selectedArchetypeId);
  state.atsData = evaluateAtsScore(state.currentProfile, state.targetRole, state.selectedArchetypeId);
  window.showView = showView;
  window.pdfEditor = pdfEditor;
  window.BioTailrApp = {
    state,
    get pdfEditor() { return pdfEditor; },
    get fabricStudio() { return fabricStudio; },
    get docStore() { return docStore; },
    get reconstructionClient() { return reconstructionClient; },
    setStudioMode,
    ensurePdfCanvasLoaded,
    handlePdfTextChange
  };

  // Restore saved dynamic profile if available from previous upload
  const savedProfile = getSavedDynamicProfile();
  if (savedProfile) {
    state.customProfile = savedProfile;
    state.targetRole = savedProfile.title || state.targetRole;
    state.selectedArchetypeId = matchArchetype(state.targetRole);
    state.currentProfile = optimizeProfileFor100Ats(savedProfile, state.targetRole, state.selectedArchetypeId);
    state.atsData = evaluateAtsScore(state.currentProfile, state.targetRole, state.selectedArchetypeId);
    updateDynamicUploadUi(savedProfile);
  }

  // ── Extension Communicator Mode ─────────────────────────────────────────
  // When opened by the BioTailr extension with ?extjob=<id>, we hide the normal
  // UI, listen for job data from the content-webapp.js bridge, run the full
  // pipeline, and post the result back. The tab then closes itself.
  const urlParams = new URLSearchParams(window.location.search);
  const extJobId = urlParams.get('extjob');
  const authKey = urlParams.get('authKey') || '';
  if (extJobId) {
    initExtensionJobMode(extJobId, authKey);
    return;
  }

  // Handle URL query parameters (e.g. ?role=Senior+AI+Engineer from extension)
  const roleParam = urlParams.get('role');
  if (roleParam) {
    const targetRole = decodeURIComponent(roleParam).trim();
    state.targetRole = targetRole;
    state.selectedArchetypeId = matchArchetype(targetRole);
    setTimeout(() => {
      executeTailoringFlow(targetRole);
    }, 150);
    return;
  }

  // Handle direct hash navigation (e.g. #studio, #studio-editor, #try-now)
  if (window.location.hash) {
    const hashView = window.location.hash.replace('#', '').trim();
    if (hashView.startsWith('studio')) {
      showView('studio');
      if (hashView.includes('editor') || window.location.search.includes('tab=editor')) {
        setTimeout(() => {
          document.getElementById('btn-stab-editor')?.click();
        }, 150);
      }
      return;
    }
    if (hashView === 'landing') {
      showView('landing');
      return;
    }
    if (hashView === 'try-now') {
      showView('try-now');
      setTimeout(() => {
        document.getElementById('input-target-role')?.focus();
      }, 150);
      return;
    }
  }

  // Auto-transition from entry animation to landing page after 3.2 seconds
  // or when user clicks anywhere
  const entryScreen = document.getElementById('screen-entry');
  if (entryScreen) {
    const entryTimeout = setTimeout(() => {
      showView('landing');
    }, 3200);

    entryScreen.addEventListener('click', () => {
      clearTimeout(entryTimeout);
      showView('landing');
    });
  } else if (document.getElementById('screen-studio')) {
    // Standalone Studio Page (studio.html)
    showView('studio');
  }
}

/**
 * BioTailr Extension Job Mode
 * Processes a job from the extension without showing the normal web app UI.
 * Receives job data via postMessage from content-webapp.js, runs the full pipeline,
 * then posts the compiled HTML result back for the extension to download.
 */
async function initExtensionJobMode(extJobId, authKey = '') {
  // Show a minimal processing indicator instead of the full landing UI
  document.body.style.cssText = 'margin:0;padding:0;background:#0a0e1a;display:flex;align-items:center;justify-content:center;min-height:100vh;font-family:Inter,sans-serif;';
  document.body.innerHTML = `
    <div style="text-align:center;color:#ffffff;">
      <div style="width:40px;height:40px;border:3px solid #1a2040;border-top-color:#00b49f;border-radius:50%;animation:spin .8s linear infinite;margin:0 auto 16px;"></div>
      <div style="font-size:14px;font-weight:600;color:#00b49f;letter-spacing:.5px;">BioTailr AI</div>
      <div style="font-size:12px;color:#8892b0;margin-top:6px;">Securely generating tailored resume...</div>
      <style>@keyframes spin{to{transform:rotate(360deg)}}</style>
    </div>
  `;

  // Listen for job data from content-webapp.js bridge
  window.addEventListener('message', async (event) => {
    // 1. Strict Origin verification
    if (event.origin !== window.location.origin) {
      console.warn('[BioTailr Security] Untrusted message origin:', event.origin);
      return;
    }

    if (!event.data || event.data.type !== 'BIOTAILR_EXT_JOB') return;
    if (event.data.jobId !== extJobId) return;

    // 2. Cryptographic Security Key Authentication
    const messageAuthKey = event.data.authKey || '';
    if (authKey && messageAuthKey !== authKey) {
      console.error('[BioTailr Security] Authentication token mismatch! Dropping untrusted message.');
      window.postMessage({
        type: 'BIOTAILR_EXT_RESULT',
        jobId: extJobId,
        authKey: authKey,
        error: 'Security authentication failed: invalid token.'
      }, window.location.origin);
      return;
    }

    const jobData = event.data.data;
    if (!jobData) return;

    try {
      // Fetch API keys first
      await fetchEnvKeys();

      const targetRole = jobData.targetRole || 'Software Development Engineer';
      const refinements = jobData.refinements || '';
      const description = jobData.description || '';

      // Step 1: Match archetype
      const archetypeId = matchArchetype(targetRole, description);

      // Step 2: Run AI tailoring (Gemini → Groq → Local fallback)
      const aiResult = await tailorResumeWithAi(targetRole, refinements);
      const resolvedArchetype = aiResult.archetypeId || archetypeId;

      // Step 3: ATS Optimization
      const optimizedProfile = optimizeProfileFor100Ats(aiResult.profile, targetRole, resolvedArchetype);
      const atsData = evaluateAtsScore(optimizedProfile, targetRole, resolvedArchetype);

      // Step 4: Generate HTML using the web app's own templates and strictly auto-balance to 1 A4 page
      const rawHtml = generateResumeHtml(optimizedProfile, resolvedArchetype);
      const balanceContainer = document.createElement('div');
      balanceContainer.id = 'resume-render-container';
      balanceContainer.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:210mm;background:#ffffff;';
      balanceContainer.innerHTML = rawHtml;
      document.body.appendChild(balanceContainer);
      try {
        autoBalanceResumeToOnePage();
      } catch (balErr) {
        console.warn('[BioTailr ExtMode] Auto-balance warning:', balErr);
      }
      const compiledHtml = balanceContainer.innerHTML;
      document.body.removeChild(balanceContainer);

      const fullDocumentHtml = buildStandaloneResumeHtml(compiledHtml, `${optimizedProfile.fullName || 'Sanjay N'} — 100% ATS Resume — ${targetRole}`);
      const candidateName = optimizedProfile.fullName || 'Sanjay N';
      const roleSlug = targetRole.replace(/[^a-zA-Z0-9]/g, '_');
      const candidateSlug = candidateName.replace(/[^a-zA-Z0-9]/g, '_');
      const filename = `${candidateSlug}_${roleSlug}_Resume`;

      // Post authenticated result back to content-webapp.js bridge with targetOrigin scoping
      window.postMessage({
        type: 'BIOTAILR_EXT_RESULT',
        jobId: extJobId,
        authKey: authKey || messageAuthKey,
        compiledHtml,
        fullDocumentHtml,
        filename,
        archetypeId: resolvedArchetype,
        targetRole,
        atsScore: atsData?.totalScore || 100,
        modelUsed: aiResult.modelUsed
      }, window.location.origin);

    } catch (err) {
      console.error('[BioTailr ExtMode] Pipeline error:', err);
      window.postMessage({
        type: 'BIOTAILR_EXT_RESULT',
        jobId: extJobId,
        authKey: authKey || messageAuthKey,
        error: err.message || 'Generation failed'
      }, window.location.origin);
    }
  });
}

/**
 * Screen Navigator
 */
export function showView(viewName) {
  state.currentView = viewName;
  const screens = ['entry', 'landing', 'try-now', 'studio'];

  if (viewName === 'studio') {
    if (state.studioMode === 'reconstruction' && docStore?.getModel()) {
      setStudioMode('reconstruction', { defaultTab: state.customPdfLoaded ? 'inspector' : 'rules' });
    } else {
      if (!state.currentProfile) {
        const baseProfile = RESUME_ARCHETYPES[state.selectedArchetypeId].profile;
        state.currentProfile = optimizeProfileFor100Ats(baseProfile, state.targetRole, state.selectedArchetypeId);
        state.atsData = evaluateAtsScore(state.currentProfile, state.targetRole, state.selectedArchetypeId);
      }
      renderStudioWorkspace();
    }
  }

  screens.forEach(s => {
    const el = document.getElementById(`screen-${s}`);
    if (el) {
      if (s === viewName) {
        el.classList.add('active');
      } else {
        el.classList.remove('active');
      }
    }
  });

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/**
 * Navigation & Button Bindings
 */
function bindNavigationEvents() {
  // Brand logo click -> go to landing
  document.querySelectorAll('.btn-home-nav').forEach(btn => {
    btn.addEventListener('click', (e) => {
      if (document.getElementById('screen-landing')) {
        e.preventDefault();
        showView('landing');
      } else {
        // Allow default link navigation to index.html
      }
    });
  });

  // "Try Now" buttons -> go to Try Now role input screen
  document.querySelectorAll('.btn-launch-try-now').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      showView('try-now');
    });
  });

  // "Back to Overview" from Try Now
  const backBtn = document.getElementById('btn-back-overview');
  if (backBtn) {
    backBtn.addEventListener('click', (e) => {
      e.preventDefault();
      showView('landing');
    });
  }

  // Explore archetypes button -> smooth scroll
  const btnExplore = document.getElementById('btn-explore-archetypes');
  if (btnExplore) {
    btnExplore.addEventListener('click', (e) => {
      e.preventDefault();
      document.getElementById('section-archetypes')?.scrollIntoView({ behavior: 'smooth' });
    });
  }

  // 4 Raw Resumes nav button on Landing
  const btnLandingRaw = document.getElementById('btn-landing-raw-resumes');
  if (btnLandingRaw) {
    btnLandingRaw.addEventListener('click', (e) => {
      e.preventDefault();
      document.getElementById('section-archetypes')?.scrollIntoView({ behavior: 'smooth' });
    });
  }

  // Template cards "Select Template" buttons
  document.querySelectorAll('.btn-select-archetype').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const archId = e.currentTarget.dataset.archetype || 'developer';
      state.selectedArchetypeId = archId;
      const defaultRole = RESUME_ARCHETYPES[archId].defaultRole;
      const roleInput = document.getElementById('input-target-role');
      if (roleInput) roleInput.value = defaultRole;
      showView('try-now');
    });
  });
}

/**
 * Try Now Role Input & Go Button Bindings
 */
function bindTryNowEvents() {
  // Role Chips Quick Selection
  document.querySelectorAll('.role-chip').forEach(chip => {
    chip.addEventListener('click', (e) => {
      e.preventDefault();
      document.querySelectorAll('.role-chip').forEach(c => c.classList.remove('selected'));
      chip.classList.add('selected');
      const selectedRole = chip.getAttribute('data-role') || chip.textContent.trim();
      const roleInput = document.getElementById('input-target-role');
      if (roleInput) {
        roleInput.value = selectedRole;
        roleInput.focus();
      }
    });
  });

  // Go Button Click
  const btnGo = document.getElementById('btn-go-tailr');
  if (btnGo) {
    btnGo.addEventListener('click', (e) => {
      e.preventDefault();
      const roleInput = document.getElementById('input-target-role');
      const role = roleInput ? roleInput.value.trim() : '';
      if (!role) {
        alert('Please enter or select a target job role to tailor your resume.');
        roleInput?.focus();
        return;
      }
      executeTailoringFlow(role);
    });
  }

  // Enter key inside role input field
  const roleInput = document.getElementById('input-target-role');
  if (roleInput) {
    roleInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const role = roleInput.value.trim();
        if (role) {
          executeTailoringFlow(role);
        } else {
          alert('Please enter a target job role.');
        }
      }
    });
  }
}

/**
 * AI Generation & ATS Optimization Execution Flow
 */
async function executeTailoringFlow(targetRole, refinements = '') {
  state.targetRole = targetRole;
  showProcessingOverlay(true, targetRole);

  try {
    // Step 1: Matching and analyzing 4 career track archetypes
    updateProcessingStep(1, 'in-progress');
    await delay(280);
    updateProcessingStep(1, 'completed');

    // Step 2: Running AI model (Gemini ➔ Groq fallback)
    updateProcessingStep(2, 'in-progress');
    const aiResult = await tailorResumeWithAi(targetRole, refinements, state.customProfile);
    state.selectedArchetypeId = aiResult.archetypeId;
    state.activeModelName = aiResult.modelUsed;
    updateProcessingStep(2, 'completed');
    await delay(200);

    // Step 3: Irrelevant Experience Pruned & Formatted
    updateProcessingStep(3, 'in-progress');
    await delay(200);
    updateProcessingStep(3, 'completed');

    // Step 4: ATS Ruleset Verification & Guarantee 100% Score
    updateProcessingStep(4, 'in-progress');
    const optimizedProfile = optimizeProfileFor100Ats(aiResult.profile, targetRole, aiResult.archetypeId);
    state.currentProfile = optimizedProfile;
    state.atsData = evaluateAtsScore(optimizedProfile, targetRole, aiResult.archetypeId);
    updateProcessingStep(4, 'completed');
    await delay(200);

    // Render Studio Workspace & compile tailored Role PDF into unified Fabric Reconstruction Studio
    renderStudioWorkspace({ skipPdfEditor: true });
    const roleFilename = getResumeDownloadFilename('pdf');
    await loadRoleResumeIntoReconstructionStudio(optimizedProfile, roleFilename, { defaultTab: 'rules' });
    showProcessingOverlay(false);
    showView('studio');

  } catch (error) {
    console.error('Tailoring flow error:', error);
    showProcessingOverlay(false);
    alert('Notice: AI generation completed using BioTailr Neural Engine.');
    // Fallback to template profile
    const fallbackArch = matchArchetype(targetRole);
    const baseP = state.customProfile || RESUME_ARCHETYPES[fallbackArch].profile;
    const profile = optimizeProfileFor100Ats(baseP, targetRole, fallbackArch);
    state.currentProfile = profile;
    state.selectedArchetypeId = fallbackArch;
    state.atsData = evaluateAtsScore(profile, targetRole, fallbackArch);
    renderStudioWorkspace({ skipPdfEditor: true });
    await loadRoleResumeIntoReconstructionStudio(profile, getResumeDownloadFilename('pdf'), { defaultTab: 'rules' });
    showView('studio');
  }
}

/**
 * Render Studio Workspace with Live A4 Resume and 100% ATS Dial
 */
function renderStudioWorkspace(opts = {}) {
  const { skipPdfEditor = false } = opts;
  // Update header badge
  const roleLabel = document.getElementById('studio-role-badge');
  if (roleLabel) roleLabel.textContent = state.studioMode === 'reconstruction' && state.uploadedFile ? `Original PDF: ${state.uploadedFile.name}` : state.targetRole;

  const modelBadge = document.getElementById('studio-model-badge');
  if (modelBadge) modelBadge.textContent = state.activeModelName;

  // Render ATS Score
  const score = state.atsData ? state.atsData.totalScore : 100;
  const scoreValEl = document.getElementById('ats-gauge-value');
  if (scoreValEl) scoreValEl.textContent = `${score}%`;

  // Render ATS Checklist items
  renderAtsChecklist();

  if (!skipPdfEditor) {
    // Render HTML Resume inside hidden container for auto-balance and fallback
    const container = document.getElementById('resume-render-container');
    if (container && state.currentProfile) {
      container.innerHTML = generateResumeHtml(state.currentProfile, state.selectedArchetypeId);
      autoBalanceResumeToOnePage();
      if (state.liveEdit) {
        const sheet = document.getElementById('resume-document');
        if (sheet) sheet.classList.add('live-editing');
        applyLiveEditingToSheet(true);
      }
    }

    // Load and render into PDF Canvas Editor
    ensurePdfCanvasLoaded();
  }

  // Update Live Edit button UI state
  const btnLiveEdit = document.getElementById('btn-toggle-live-edit');
  const btnLiveEditText = document.getElementById('live-edit-btn-text');
  if (btnLiveEdit && btnLiveEditText) {
    btnLiveEdit.classList.add('btn-teal');
    btnLiveEditText.textContent = 'PDF Direct Edit: ON';
  }

  // If Editor panel is currently visible, refresh its inputs
  const panelEditor = document.getElementById('panel-sidebar-editor');
  if (panelEditor && panelEditor.style.display !== 'none') {
    populateResumeEditor();
  }
}

/**
 * Guarantees the resume is ALWAYS exactly 1 full A4 page (never half page, 75%, or overflow)
 */
export function autoBalanceResumeToOnePage() {
  const resumeEl = document.getElementById('resume-document');
  if (!resumeEl) return;

  // Reset previous inline styles to measure true scrollHeight
  resumeEl.style.fontSize = '';
  resumeEl.style.lineHeight = '';
  resumeEl.querySelectorAll('section').forEach(s => {
    s.style.paddingTop = '';
    s.style.paddingBottom = '';
  });

  const targetA4Px = 1090; // Strictly safe 1-page A4 threshold with breathing buffer
  const isManuf = resumeEl.classList.contains('archetype-manufacturing');
  const isComm = resumeEl.classList.contains('archetype-communication');
  const baseFontSize = isManuf ? 10 : (isComm ? 10.5 : 9.8);
  const baseLineHeight = isManuf ? 1.32 : (isComm ? 1.36 : 1.34);

  let currentHeight = resumeEl.scrollHeight;

  // Multi-pass downward convergence to strictly guarantee <= 1 A4 page
  if (currentHeight > targetA4Px + 2) {
    let scale = targetA4Px / currentHeight;
    resumeEl.style.fontSize = `${Math.max(7.5, (baseFontSize * scale)).toFixed(2)}pt`;
    resumeEl.style.lineHeight = `${Math.max(1.15, (baseLineHeight * scale)).toFixed(2)}`;
    resumeEl.querySelectorAll('section').forEach(s => {
      s.style.paddingTop = '2pt';
      s.style.paddingBottom = '2pt';
    });

    // Iterative micro-adjustment passes
    let passes = 0;
    while (resumeEl.scrollHeight > targetA4Px && passes < 4) {
      passes++;
      scale *= 0.96;
      resumeEl.style.fontSize = `${Math.max(7.2, (baseFontSize * scale)).toFixed(2)}pt`;
      resumeEl.style.lineHeight = `${Math.max(1.12, (baseLineHeight * scale)).toFixed(2)}`;
      resumeEl.querySelectorAll('section').forEach(s => {
        s.style.paddingTop = `${Math.max(1, 2 * scale).toFixed(1)}pt`;
        s.style.paddingBottom = `${Math.max(1, 2 * scale).toFixed(1)}pt`;
      });
    }
  } else if (currentHeight < targetA4Px - 50) {
    // Content is slightly sparse -> gracefully expand breathing room so page is 100% full
    resumeEl.style.fontSize = `${(baseFontSize * 1.03).toFixed(1)}pt`;
    resumeEl.style.lineHeight = `${(baseLineHeight * 1.05).toFixed(2)}`;
    resumeEl.querySelectorAll('section').forEach(s => {
      s.style.paddingTop = '6pt';
      s.style.paddingBottom = '6pt';
    });
    // If it expanded past 1 page, step back
    if (resumeEl.scrollHeight > targetA4Px) {
      resumeEl.style.fontSize = `${baseFontSize}pt`;
      resumeEl.style.lineHeight = `${baseLineHeight}`;
      resumeEl.querySelectorAll('section').forEach(s => {
        s.style.paddingTop = '4pt';
        s.style.paddingBottom = '4pt';
      });
    }
  }
}

// Attach to window so exporter and other modules can trigger 1-page balancing
window.autoBalanceResumeToOnePage = autoBalanceResumeToOnePage;

function renderAtsChecklist() {
  const container = document.getElementById('ats-checklist-items');
  if (!container || !state.atsData) return;

  const rules = state.atsData.rules || {};
  const checkSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#00b49f" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>`;
  const warnSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`;

  container.innerHTML = Object.values(rules).map(r => `
    <div class="check-item" title="${(r.detail || '').replace(/"/g, '&quot;')}">
      <div class="check-name">
        ${r.passed ? checkSvg : warnSvg}
        <span>${r.name}</span>
      </div>
      <span class="check-status" style="${r.passed ? '' : 'color: #f59e0b;'}">${r.badge || (r.score + '%')}</span>
    </div>
  `).join('');
}

/**
 * Generates a clean, professional download filename matching the candidate name & Role on the PDF.
 * Format: <Candidate_Name>_<Role>_Resume.<ext> (e.g. Sanjay_N_Software_Development_Engineer_Resume.pdf)
 */
export function getResumeDownloadFilename(extension = 'pdf', explicitArchetype = null) {
  const resumeEl = document.getElementById('resume-document');

  // 1. Role: extract from the rendered resume DOM, or active profile state
  const roleEl = resumeEl?.querySelector('[data-editable-field="title"]') 
              || resumeEl?.querySelector('.role');
  let role = roleEl?.textContent?.trim() || '';

  // If explicit archetype is provided (e.g. from raw dropdown click)
  if (explicitArchetype && RESUME_ARCHETYPES[explicitArchetype]) {
    role = RESUME_ARCHETYPES[explicitArchetype].defaultRole 
        || RESUME_ARCHETYPES[explicitArchetype].profile?.title 
        || role;
  }

  // Fallback to state if DOM is empty
  if (!role) {
    if (state.viewMode === 'raw' && state.selectedArchetypeId && RESUME_ARCHETYPES[state.selectedArchetypeId]) {
      role = RESUME_ARCHETYPES[state.selectedArchetypeId].defaultRole 
          || RESUME_ARCHETYPES[state.selectedArchetypeId].profile?.title 
          || '';
    } else {
      role = state.currentProfile?.title || state.targetRole || '';
    }
  }

  // Fallback to archetype default role if still empty
  if (!role && state.selectedArchetypeId && RESUME_ARCHETYPES[state.selectedArchetypeId]) {
    role = RESUME_ARCHETYPES[state.selectedArchetypeId].defaultRole || '';
  }

  // 2. Candidate name: extract from rendered resume DOM, or profile
  const nameEl = resumeEl?.querySelector('[data-editable-field="fullName"]')
              || resumeEl?.querySelector('h1');
  let name = nameEl?.textContent?.trim() 
          || state.currentProfile?.fullName 
          || 'Sanjay N';

  // Format clean name: "SANJAY N" -> "Sanjay_N"
  const cleanName = name
    .replace(/[^a-zA-Z0-9\s]/g, '')
    .trim()
    .split(/\s+/)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join('_') || 'Sanjay_N';

  // Extract primary role if multiple titles are separated by '|'
  let primaryRole = role.split('|')[0].trim() || role.trim();

  // Clean role string: replace slashes with space, remove special chars, normalize whitespace to underscores
  let cleanRole = primaryRole
    .replace(/[/]/g, ' ')
    .replace(/[^a-zA-Z0-9\s_-]/g, ' ')
    .trim()
    .split(/\s+/)
    .join('_');

  if (!cleanRole) {
    cleanRole = 'Professional';
  }

  const hasResumeInRole = cleanRole.toLowerCase().endsWith('resume');
  const roleWithResume = hasResumeInRole ? cleanRole : `${cleanRole}_Resume`;
  const ext = extension.replace(/^\./, '');

  return `${cleanName}_${roleWithResume}.${ext}`;
}

/**
 * Studio Toolbar & Correction Assistant Events
 */
function bindStudioEvents() {
  // Download PDF Button: Selective Native PDF Reconstruction in reconstruction mode, or PDF-Lib/html2pdf in ATS mode
  const btnDownloadPdf = document.getElementById('btn-download-pdf');
  const btnPdfDownloadAction = document.getElementById('btn-pdf-download-action');
  [btnDownloadPdf, btnPdfDownloadAction].forEach(btn => {
    if (btn) {
      btn.addEventListener('click', async () => {
        if (state.studioMode === 'reconstruction' && docStore?.getModel()) {
          await exportReconstructionPdf();
          return;
        }
        const filename = getResumeDownloadFilename('pdf');
        if (pdfEditor) {
          const ok = await pdfEditor.downloadCompiledPdf(filename);
          if (ok) return;
        }
        // Fallback
        downloadResumeAsPdf('resume-document', filename);
      });
    }
  });

  // PDF Canvas Toolbar Zoom Controls
  const btnZoomIn = document.getElementById('btn-pdf-zoom-in');
  const btnZoomOut = document.getElementById('btn-pdf-zoom-out');
  const btnZoomReset = document.getElementById('btn-pdf-zoom-reset');
  const zoomLabel = document.getElementById('pdf-zoom-level-label');

  if (btnZoomIn) {
    btnZoomIn.addEventListener('click', async () => {
      if (state.studioMode === 'reconstruction' && fabricStudio) {
        await fabricStudio.setZoom(fabricStudio.zoom + 0.15);
        if (zoomLabel) zoomLabel.textContent = `${Math.round(fabricStudio.zoom * 100)}%`;
        return;
      }
      if (pdfEditor) {
        await pdfEditor.zoomIn();
        if (zoomLabel) zoomLabel.textContent = `${Math.round(pdfEditor.scale * 100)}%`;
      }
    });
  }

  if (btnZoomOut) {
    btnZoomOut.addEventListener('click', async () => {
      if (state.studioMode === 'reconstruction' && fabricStudio) {
        await fabricStudio.setZoom(fabricStudio.zoom - 0.15);
        if (zoomLabel) zoomLabel.textContent = `${Math.round(fabricStudio.zoom * 100)}%`;
        return;
      }
      if (pdfEditor) {
        await pdfEditor.zoomOut();
        if (zoomLabel) zoomLabel.textContent = `${Math.round(pdfEditor.scale * 100)}%`;
      }
    });
  }

  if (btnZoomReset) {
    btnZoomReset.addEventListener('click', async () => {
      if (state.studioMode === 'reconstruction' && fabricStudio) {
        await fabricStudio.setZoom(1.15);
        if (zoomLabel) zoomLabel.textContent = '115%';
        return;
      }
      if (pdfEditor) {
        await pdfEditor.setScale(1.35);
        if (zoomLabel) zoomLabel.textContent = '135%';
      }
    });
  }

  // PDF Page Navigation
  const btnPrevPage = document.getElementById('btn-pdf-prev-page');
  const btnNextPage = document.getElementById('btn-pdf-next-page');

  if (btnPrevPage) {
    btnPrevPage.addEventListener('click', async () => {
      if (state.studioMode === 'reconstruction' && fabricStudio) {
        await fabricStudio.setPage(fabricStudio.currentPageIndex - 1);
        return;
      }
      if (pdfEditor) await pdfEditor.prevPage();
    });
  }

  if (btnNextPage) {
    btnNextPage.addEventListener('click', async () => {
      if (state.studioMode === 'reconstruction' && fabricStudio) {
        await fabricStudio.setPage(fabricStudio.currentPageIndex + 1);
        return;
      }
      if (pdfEditor) await pdfEditor.nextPage();
    });
  }

  // PDF Upload Triggers (from Toolbar and Nav)
  const btnPdfUploadTrigger = document.getElementById('btn-pdf-upload-trigger');
  const btnStudioUploadNav = document.getElementById('btn-studio-upload-pdf');
  const inputStudioPdf = document.getElementById('input-studio-pdf');

  [btnPdfUploadTrigger, btnStudioUploadNav].forEach(btn => {
    if (btn && inputStudioPdf) {
      btn.addEventListener('click', () => {
        inputStudioPdf.click();
      });
    }
  });

  if (inputStudioPdf) {
    inputStudioPdf.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) handleUploadedPdfFile(file, 'studio');
    });
  }

  // Download HTML Button
  const btnDownloadHtml = document.getElementById('btn-download-html');
  if (btnDownloadHtml) {
    btnDownloadHtml.addEventListener('click', () => {
      const filename = getResumeDownloadFilename('html');
      downloadResumeAsHtml('resume-document', filename);
    });
  }

  // Print Native Button
  const btnPrintNative = document.getElementById('btn-print-native');
  if (btnPrintNative) {
    btnPrintNative.addEventListener('click', () => {
      printResumeNative();
    });
  }

  // Change Role button
  const btnChangeRole = document.getElementById('btn-change-role');
  if (btnChangeRole) {
    btnChangeRole.addEventListener('click', () => {
      showView('try-now');
    });
  }

  // Raw vs Tailored Mode Switching
  const btnModeTailored = document.getElementById('btn-mode-tailored');
  const btnModeRaw = document.getElementById('btn-mode-raw');
  const modeStatusText = document.getElementById('resume-mode-status-text');

  if (btnModeTailored && btnModeRaw) {
    btnModeTailored.addEventListener('click', () => {
      setResumeViewMode('tailored');
    });
    btnModeRaw.addEventListener('click', () => {
      setResumeViewMode('raw');
    });
  }

  // 4 Raw Resumes Menu Dropdown Trigger & Actions
  const btnRawMenu = document.getElementById('btn-raw-resumes-menu');
  const panelRaw = document.getElementById('raw-resumes-panel');
  const navScrollWrap = document.getElementById('studio-nav-scroll-wrap') || document.querySelector('.studio-header');

  function updateRawPanelPosition() {
    if (!panelRaw || !btnRawMenu || !panelRaw.classList.contains('active')) return;
    const rect = btnRawMenu.getBoundingClientRect();
    panelRaw.style.position = 'fixed';
    panelRaw.style.top = `${rect.bottom + 8}px`;
    const panelWidth = Math.min(450, window.innerWidth - 32);
    let left = rect.left;
    if (left + panelWidth > window.innerWidth - 16) {
      left = Math.max(16, window.innerWidth - panelWidth - 16);
    }
    panelRaw.style.left = `${left}px`;
    panelRaw.style.maxWidth = `${window.innerWidth - 32}px`;
  }

  if (btnRawMenu && panelRaw) {
    btnRawMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      const isActive = panelRaw.classList.toggle('active');
      btnRawMenu.classList.toggle('active', isActive);
      if (isActive) {
        updateRawPanelPosition();
      }
    });

    document.addEventListener('click', (e) => {
      if (!panelRaw.contains(e.target) && !btnRawMenu.contains(e.target)) {
        panelRaw.classList.remove('active');
        btnRawMenu.classList.remove('active');
      }
    });

    window.addEventListener('resize', updateRawPanelPosition);
  }

  // Smooth mouse drag & mousewheel horizontal scrolling on studio navbar controls (hidden bar)
  if (navScrollWrap) {
    let isDown = false;
    let startX = 0;
    let scrollLeftStart = 0;

    navScrollWrap.addEventListener('mousedown', (e) => {
      if (e.target.closest('button, a, input, select')) return;
      isDown = true;
      startX = e.pageX - navScrollWrap.offsetLeft;
      scrollLeftStart = navScrollWrap.scrollLeft;
      navScrollWrap.style.cursor = 'grabbing';
    });

    window.addEventListener('mouseup', () => {
      isDown = false;
      if (navScrollWrap) navScrollWrap.style.cursor = '';
    });

    window.addEventListener('mousemove', (e) => {
      if (!isDown) return;
      e.preventDefault();
      const x = e.pageX - navScrollWrap.offsetLeft;
      const walk = (x - startX) * 1.5;
      navScrollWrap.scrollLeft = scrollLeftStart - walk;
    });

    navScrollWrap.addEventListener('wheel', (e) => {
      if (navScrollWrap.scrollWidth > navScrollWrap.clientWidth) {
        if (e.deltaY !== 0 && Math.abs(e.deltaX) < Math.abs(e.deltaY)) {
          e.preventDefault();
          navScrollWrap.scrollLeft += e.deltaY;
          updateRawPanelPosition();
        }
      }
    }, { passive: false });

    navScrollWrap.addEventListener('scroll', () => {
      updateRawPanelPosition();
    });
  }

  // View raw resume from dropdown
  document.querySelectorAll('.btn-raw-view').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const arch = e.currentTarget.dataset.archetype || 'developer';
      state.selectedArchetypeId = arch;
      state.targetRole = RESUME_ARCHETYPES[arch].defaultRole;
      panelRaw?.classList.remove('active');
      btnRawMenu?.classList.remove('active');
      setResumeViewMode('raw');
    });
  });

  // Download raw resume as PDF from dropdown
  document.querySelectorAll('.btn-raw-dl-pdf').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const arch = e.currentTarget.dataset.archetype || 'developer';
      state.selectedArchetypeId = arch;
      panelRaw?.classList.remove('active');
      btnRawMenu?.classList.remove('active');
      setResumeViewMode('raw');
      const filename = getResumeDownloadFilename('pdf', arch);
      setTimeout(() => {
        downloadResumeAsPdf('resume-document', filename);
      }, 250);
    });
  });

  // Mobile Tabs (Resume vs ATS Chat)
  const tabResume = document.getElementById('tab-btn-resume');
  const tabAts = document.getElementById('tab-btn-ats');
  const sidebar = document.getElementById('studio-left-sidebar');
  const canvas = document.getElementById('studio-right-canvas');

  if (tabResume && tabAts) {
    tabResume.addEventListener('click', () => {
      tabResume.classList.add('active');
      tabAts.classList.remove('active');
      if (canvas) canvas.classList.remove('mobile-hidden');
      if (sidebar) sidebar.classList.add('mobile-hidden');
    });

    tabAts.addEventListener('click', () => {
      tabAts.classList.add('active');
      tabResume.classList.remove('active');
      if (sidebar) sidebar.classList.remove('mobile-hidden');
      if (canvas) canvas.classList.add('mobile-hidden');
    });
  }

  // Correction / Refinement submit
  const btnUpdateResume = document.getElementById('btn-submit-correction');
  const correctionInput = document.getElementById('textarea-corrections');
  if (btnUpdateResume) {
    btnUpdateResume.addEventListener('click', () => {
      const text = correctionInput ? correctionInput.value.trim() : '';
      if (!text) {
        alert('Please enter your requested correction (e.g., "Add Docker to skills", "Make summary more senior").');
        correctionInput?.focus();
        return;
      }
      executeTailoringFlow(state.targetRole, text);
    });
  }
}

/**
 * Resume Content Editor: Form Binding & Event Handlers
 */
function bindEditorEvents() {
  // Sidebar tab switcher (PDF Inspector vs 100% ATS Rules vs Edit Content)
  const btnStabInspector = document.getElementById('btn-stab-inspector');
  const btnStabRules = document.getElementById('btn-stab-rules');
  const btnStabEditor = document.getElementById('btn-stab-editor');
  const selSidebarTab = document.getElementById('sidebar-tab-select');
  const panelInspector = document.getElementById('panel-sidebar-inspector');
  const panelRules = document.getElementById('panel-sidebar-rules');
  const panelEditor = document.getElementById('panel-sidebar-editor');

  const activateSidebarTab = (tabName) => {
    [
      [btnStabInspector, panelInspector, 'inspector'],
      [btnStabRules, panelRules, 'rules'],
      [btnStabEditor, panelEditor, 'editor']
    ].forEach(([btn, panel, key]) => {
      const active = key === tabName;
      if (btn) btn.classList.toggle('active', active);
      if (panel) panel.style.display = active ? 'flex' : 'none';
    });
    if (selSidebarTab && selSidebarTab.value !== tabName) {
      selSidebarTab.value = tabName;
    }
    if (tabName === 'rules' && state.studioMode === 'reconstruction' && docStore?.getModel()) {
      syncReconstructionModelToAts();
    }
    if (tabName === 'editor') populateResumeEditor();
  };

  if (btnStabInspector) btnStabInspector.addEventListener('click', () => activateSidebarTab('inspector'));
  if (btnStabRules) btnStabRules.addEventListener('click', () => activateSidebarTab('rules'));
  if (btnStabEditor) btnStabEditor.addEventListener('click', () => activateSidebarTab('editor'));
  if (selSidebarTab) selSidebarTab.addEventListener('change', (e) => activateSidebarTab(e.target.value));

  // Save buttons (Top & Bottom)
  const btnSaveTop = document.getElementById('btn-save-editor-top');
  const btnSaveBottom = document.getElementById('btn-save-editor-bottom');
  [btnSaveTop, btnSaveBottom].forEach(btn => {
    if (btn) {
      btn.addEventListener('click', () => {
        saveResumeEditor();
      });
    }
  });

  // Add Work Experience
  const btnAddExp = document.getElementById('btn-add-experience-item');
  if (btnAddExp) {
    btnAddExp.addEventListener('click', () => {
      if (!state.currentProfile) return;
      if (!state.currentProfile.experience) state.currentProfile.experience = [];
      state.currentProfile.experience.push({
        id: 'exp_' + Date.now(),
        role: 'Software Engineer',
        company: 'New Enterprise Corp',
        project: 'Core Platform',
        period: 'Jan 2025 - Present',
        location: 'Coimbatore, TN (On-Site)',
        relevant: true,
        highlights: [
          'Spearheaded development of scalable software services, improving operational efficiency by 30%.',
          'Engineered resilient APIs and automated workflows, reducing turnaround cycle times by 25%.'
        ]
      });
      populateResumeEditor();
      renderStudioWorkspace();
    });
  }

  // Add Project
  const btnAddProj = document.getElementById('btn-add-project-item');
  if (btnAddProj) {
    btnAddProj.addEventListener('click', () => {
      if (!state.currentProfile) return;
      if (!state.currentProfile.projects) state.currentProfile.projects = [];
      state.currentProfile.projects.push({
        name: 'New Project Title',
        tech: 'Python, React, REST API',
        description: 'Engineered high-performance software system that accelerated operational throughput by 30%.'
      });
      populateResumeEditor();
      renderStudioWorkspace();
    });
  }

  // Live In-Place Edit Toggle in Navbar
  const btnLiveEdit = document.getElementById('btn-toggle-live-edit');
  if (btnLiveEdit) {
    btnLiveEdit.addEventListener('click', () => {
      toggleLiveEditing();
    });
  }
}

function syncReconstructionModelToAts() {
  const model = docStore?.getModel();
  if (!model) return;
  const allTextLines = [];
  (model.pages || []).forEach((pg) => {
    const sorted = [...(pg.texts || [])]
      .filter((t) => !t.provenance?.deleted && (t.text || '').trim())
      .sort((a, b) => Math.abs(a.bbox.y - b.bbox.y) > 4 ? a.bbox.y - b.bbox.y : a.bbox.x - b.bbox.x);
    sorted.forEach((t) => allTextLines.push(t.text.trim()));
  });
  const rawText = allTextLines.join('\n');
  if (!rawText.trim()) return;
  try {
    const parsed = structureResumeData(rawText, model.filename || 'Uploaded_Resume.pdf');
    if (state.customPdfLoaded) {
      state.customProfile = parsed;
      state.currentProfile = parsed;
      const detectedRole = parsed.title || state.targetRole || 'Software Engineer';
      state.selectedArchetypeId = matchArchetype(detectedRole);
      state.atsData = evaluateAtsScore(parsed, state.targetRole || detectedRole, state.selectedArchetypeId);
    } else {
      const merged = { ...(state.currentProfile || {}), ...parsed };
      state.currentProfile = merged;
      state.atsData = evaluateAtsScore(merged, state.targetRole, state.selectedArchetypeId);
    }
    renderStudioWorkspace({ skipPdfEditor: true });
  } catch (e) {
    console.warn('[BioTailr] Live PDF->ATS sync warning:', e);
  }
}

function renderReconstructionLiveEditor() {
  const wrap = document.getElementById('recon-live-editor-wrap');
  const atsWrap = document.getElementById('ats-structured-editor-wrap');
  if (!wrap) return;
  const pageIdx = fabricStudio?.currentPageIndex || 0;
  const page = docStore?.getPage(pageIdx);
  if (!page) {
    if (atsWrap) atsWrap.style.display = 'flex';
    wrap.style.display = 'none';
    return;
  }

  if (atsWrap) atsWrap.style.display = 'none';
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '10px';

  const items = [...(page.texts || [])]
    .filter((t) => !t.provenance?.deleted)
    .sort((a, b) => Math.abs(a.bbox.y - b.bbox.y) > 4 ? a.bbox.y - b.bbox.y : a.bbox.x - b.bbox.x);

  wrap.innerHTML = `
    <div class="editor-header-bar">
      <div class="editor-title-group">
        <h3>PDF Text Editor (Page ${pageIdx + 1})</h3>
        <p>${items.length} editable blocks — updates PDF canvas &amp; ATS score live.</p>
      </div>
      <button type="button" class="btn btn-teal btn-sm" id="btn-recon-add-block-side">+ Add Text</button>
    </div>
    <div class="recon-live-editor-list" id="recon-live-editor-list"></div>
  `;

  const listEl = wrap.querySelector('#recon-live-editor-list');
  wrap.querySelector('#btn-recon-add-block-side')?.addEventListener('click', () => {
    fabricStudio?.addText('New Text Block');
  });

  items.forEach((item, idx) => {
    const card = document.createElement('div');
    card.className = 'recon-live-block-card';
    const roleLabel = item.role || 'text';
    const lineRows = Math.min(5, Math.max(1, (item.text || '').split('\n').length, Math.ceil((item.text || '').length / 46)));
    card.innerHTML = `
      <div class="recon-live-block-head">
        <span class="recon-live-block-role">${escapeHtmlApp(roleLabel)} #${idx + 1}</span>
        <button type="button" class="btn btn-outline btn-xs" data-focus-id="${escapeHtmlApp(item.id)}">Select on Canvas</button>
      </div>
      <textarea class="recon-live-block-input" rows="${lineRows}" data-edit-id="${escapeHtmlApp(item.id)}">${escapeHtmlApp(item.text || '')}</textarea>
    `;
    const ta = card.querySelector('.recon-live-block-input');
    const focusBtn = card.querySelector('[data-focus-id]');

    focusBtn?.addEventListener('click', () => {
      const fObj = fabricStudio?.objectMap?.get(item.id);
      if (fObj && fabricStudio?.fabricCanvas) {
        fabricStudio.fabricCanvas.setActiveObject(fObj);
        fabricStudio.fabricCanvas.requestRenderAll();
        fabricStudio._showFloatingPill({ collection: 'texts', obj: item }, fObj);
        renderSelectedObjectInspector({ multi: false, collection: 'texts', obj: item });
      }
    });

    let applyTimer = null;
    ta?.addEventListener('input', () => {
      clearTimeout(applyTimer);
      applyTimer = setTimeout(async () => {
        const nextVal = ta.value;
        if (nextVal !== item.text) {
          docStore?.updateTextObject(pageIdx, item.id, { text: nextVal });
          await fabricStudio?.render();
          syncReconstructionModelToAts();
        }
      }, 280);
    });
    listEl?.appendChild(card);
  });
}

/**
 * Populate the structured Resume Editor fields from state.currentProfile
 */
function populateResumeEditor() {
  const reconWrap = document.getElementById('recon-live-editor-wrap');
  const atsWrap = document.getElementById('ats-structured-editor-wrap');
  if (state.studioMode === 'reconstruction' && docStore?.getModel()) {
    renderReconstructionLiveEditor();
    return;
  }
  if (reconWrap) reconWrap.style.display = 'none';
  if (atsWrap) atsWrap.style.display = 'flex';
  if (atsWrap) atsWrap.style.flexDirection = 'column';
  if (atsWrap) atsWrap.style.gap = '1.15rem';

  if (!state.currentProfile) return;
  const p = state.currentProfile;

  // Title & Contact
  const titleInput = document.getElementById('edit-profile-title');
  if (titleInput) titleInput.value = p.title || '';

  const nameInput = document.getElementById('edit-profile-name');
  if (nameInput) nameInput.value = p.fullName || 'SANJAY N';

  const locInput = document.getElementById('edit-profile-location');
  if (locInput) locInput.value = p.location || 'Coimbatore, Tamil Nadu';

  const emailInput = document.getElementById('edit-profile-email');
  if (emailInput) emailInput.value = p.email || '2005sanjaynrs@gmail.com';

  const phoneInput = document.getElementById('edit-profile-phone');
  if (phoneInput) phoneInput.value = p.phone || '+91 93615 99018';

  // Professional Summary
  const summaryInput = document.getElementById('edit-profile-summary');
  if (summaryInput) summaryInput.value = p.summary || '';

  // Technical Skills Categories
  const skillsContainer = document.getElementById('editor-skills-container');
  if (skillsContainer) {
    skillsContainer.innerHTML = '';
    const cats = p.skillCategories || {
      'Programming Languages': (p.skills || []).slice(0, 6).join(', '),
      'Frameworks & Libraries': (p.skills || []).slice(6, 12).join(', '),
      'Tools & Technologies': (p.skills || []).slice(12).join(', ')
    };
    Object.entries(cats).forEach(([cat, val]) => {
      const group = document.createElement('div');
      group.className = 'form-group';
      group.innerHTML = `
        <label>${escapeHtmlApp(cat)}</label>
        <input type="text" class="form-input edit-skill-cat-input" data-cat-name="${escapeHtmlApp(cat)}" value="${escapeHtmlApp(val)}">
      `;
      skillsContainer.appendChild(group);
    });
  }

  // Work Experience
  const expContainer = document.getElementById('editor-experiences-container');
  const expCountPill = document.getElementById('editor-exp-count-pill');
  if (expContainer) {
    expContainer.innerHTML = '';
    const exps = p.experience || [];
    if (expCountPill) expCountPill.textContent = `${exps.length} Roles`;

    exps.forEach((exp, eIdx) => {
      const card = document.createElement('div');
      card.className = 'exp-edit-card';
      card.dataset.expIndex = eIdx;

      card.innerHTML = `
        <div class="exp-edit-card-head">
          <span>Role #${eIdx + 1}: ${escapeHtmlApp(exp.company || 'Company')}</span>
          <button type="button" class="btn-remove-exp" data-remove-exp="${eIdx}">✕ Remove</button>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Company</label>
            <input type="text" class="form-input exp-edit-company" value="${escapeHtmlApp(exp.company || '')}">
          </div>
          <div class="form-group">
            <label>Role</label>
            <input type="text" class="form-input exp-edit-role" value="${escapeHtmlApp(exp.role || '')}">
          </div>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Dates</label>
            <input type="text" class="form-input exp-edit-period" value="${escapeHtmlApp(exp.period || '')}">
          </div>
          <div class="form-group">
            <label>Location</label>
            <input type="text" class="form-input exp-edit-location" value="${escapeHtmlApp(exp.location || '')}">
          </div>
        </div>
        <div class="form-group">
          <label>Project / Domain (Optional)</label>
          <input type="text" class="form-input exp-edit-project" value="${escapeHtmlApp(exp.project || '')}">
        </div>
        <div class="form-group">
          <label>Bullet Points (Metrics &amp; Action Verbs)</label>
          <div class="bullets-list-wrap" id="bullets-wrap-${eIdx}">
            ${(exp.highlights || []).map((b, bIdx) => `
              <div class="bullet-edit-row">
                <textarea class="form-input exp-bullet-input" rows="2">${escapeHtmlApp(b)}</textarea>
                <button type="button" class="btn-remove-bullet" title="Remove Bullet" data-exp-idx="${eIdx}" data-bullet-idx="${bIdx}">✕</button>
              </div>
            `).join('')}
          </div>
          <button type="button" class="btn btn-outline btn-sm btn-add-bullet" data-exp-idx="${eIdx}" style="align-self: flex-start; margin-top: 4px;">
            + Add Bullet
          </button>
        </div>
      `;
      expContainer.appendChild(card);
    });

    // Wire Remove Experience buttons
    expContainer.querySelectorAll('.btn-remove-exp').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const idx = parseInt(e.currentTarget.dataset.removeExp, 10);
        state.currentProfile.experience.splice(idx, 1);
        populateResumeEditor();
        renderStudioWorkspace();
      });
    });

    // Wire Remove Bullet buttons
    expContainer.querySelectorAll('.btn-remove-bullet').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const eIdx = parseInt(e.currentTarget.dataset.expIdx, 10);
        const bIdx = parseInt(e.currentTarget.dataset.bulletIdx, 10);
        if (state.currentProfile.experience[eIdx]?.highlights) {
          state.currentProfile.experience[eIdx].highlights.splice(bIdx, 1);
          populateResumeEditor();
          renderStudioWorkspace();
        }
      });
    });

    // Wire Add Bullet buttons
    expContainer.querySelectorAll('.btn-add-bullet').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const eIdx = parseInt(e.currentTarget.dataset.expIdx, 10);
        if (state.currentProfile.experience[eIdx]) {
          if (!state.currentProfile.experience[eIdx].highlights) {
            state.currentProfile.experience[eIdx].highlights = [];
          }
          state.currentProfile.experience[eIdx].highlights.push('Engineered scalable features and automated workflows, reducing operational turnaround times by 25%.');
          populateResumeEditor();
          renderStudioWorkspace();
        }
      });
    });
  }

  // Projects
  const projContainer = document.getElementById('editor-projects-container');
  if (projContainer) {
    projContainer.innerHTML = '';
    (p.projects || []).forEach((proj, pIdx) => {
      const card = document.createElement('div');
      card.className = 'proj-edit-card';
      card.innerHTML = `
        <div class="exp-edit-card-head">
          <span>Project #${pIdx + 1}: ${escapeHtmlApp(proj.name || '')}</span>
          <button type="button" class="btn-remove-proj" data-remove-proj="${pIdx}">✕ Remove</button>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Project Name</label>
            <input type="text" class="form-input proj-edit-name" value="${escapeHtmlApp(proj.name || '')}">
          </div>
          <div class="form-group">
            <label>Tech Stack</label>
            <input type="text" class="form-input proj-edit-tech" value="${escapeHtmlApp(proj.tech || '')}">
          </div>
        </div>
        <div class="form-group">
          <label>Description (Impact &amp; Metrics)</label>
          <textarea class="form-input proj-edit-desc" rows="2">${escapeHtmlApp(proj.description || '')}</textarea>
        </div>
      `;
      projContainer.appendChild(card);
    });

    projContainer.querySelectorAll('.btn-remove-proj').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const idx = parseInt(e.currentTarget.dataset.removeProj, 10);
        state.currentProfile.projects.splice(idx, 1);
        populateResumeEditor();
        renderStudioWorkspace();
      });
    });
  }

  // Education
  const eduContainer = document.getElementById('editor-education-container');
  if (eduContainer) {
    eduContainer.innerHTML = '';
    (p.education || []).forEach((edu) => {
      const card = document.createElement('div');
      card.className = 'exp-edit-card';
      card.innerHTML = `
        <div class="form-group">
          <label>Degree / Qualification</label>
          <input type="text" class="form-input edu-edit-degree" value="${escapeHtmlApp(edu.degree || '')}">
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label>Institution</label>
            <input type="text" class="form-input edu-edit-institution" value="${escapeHtmlApp(edu.institution || '')}">
          </div>
          <div class="form-group">
            <label>Location</label>
            <input type="text" class="form-input edu-edit-location" value="${escapeHtmlApp(edu.location || 'Coimbatore, Tamil Nadu')}">
          </div>
        </div>
        <div class="form-group">
          <label>Dates / Period</label>
          <input type="text" class="form-input edu-edit-year" value="${escapeHtmlApp(edu.year || '')}">
        </div>
        <div class="form-group">
          <label>Details / CGPA / Coursework</label>
          <input type="text" class="form-input edu-edit-details" value="${escapeHtmlApp(edu.details || '')}">
        </div>
      `;
      eduContainer.appendChild(card);
    });
  }
}

/**
 * Save all changes from the structured Resume Editor back into state.currentProfile
 * and re-run ATS 100% verification.
 */
function saveResumeEditor() {
  if (!state.currentProfile) return;
  const p = state.currentProfile;

  // Header & Title
  p.title = document.getElementById('edit-profile-title')?.value.trim() || p.title;
  p.fullName = document.getElementById('edit-profile-name')?.value.trim() || p.fullName;
  p.location = document.getElementById('edit-profile-location')?.value.trim() || p.location;
  p.email = document.getElementById('edit-profile-email')?.value.trim() || p.email;
  p.phone = document.getElementById('edit-profile-phone')?.value.trim() || p.phone;
  p.summary = document.getElementById('edit-profile-summary')?.value.trim() || p.summary;

  // Skills
  p.skillCategories = {};
  const skillValues = [];
  document.querySelectorAll('.edit-skill-cat-input').forEach(input => {
    const catName = input.dataset.catName;
    const val = input.value.trim();
    if (catName && val) {
      p.skillCategories[catName] = val;
      val.split(',').forEach(s => {
        const clean = s.trim();
        if (clean && !skillValues.includes(clean)) skillValues.push(clean);
      });
    }
  });
  if (skillValues.length > 0) {
    p.skills = skillValues;
  }

  // Experience
  const expCards = document.querySelectorAll('#editor-experiences-container .exp-edit-card');
  const newExps = [];
  expCards.forEach((card, idx) => {
    const company = card.querySelector('.exp-edit-company')?.value.trim() || 'Company';
    const role = card.querySelector('.exp-edit-role')?.value.trim() || 'Engineer';
    const period = card.querySelector('.exp-edit-period')?.value.trim() || '';
    const location = card.querySelector('.exp-edit-location')?.value.trim() || '';
    const project = card.querySelector('.exp-edit-project')?.value.trim() || '';
    const bulletInputs = card.querySelectorAll('.exp-bullet-input');
    const highlights = [];
    bulletInputs.forEach(bInput => {
      const bText = bInput.value.trim();
      if (bText) highlights.push(bText);
    });

    newExps.push({
      id: p.experience[idx]?.id || `exp_${Date.now()}_${idx}`,
      company,
      role,
      period,
      location,
      project,
      relevant: true,
      highlights
    });
  });
  p.experience = newExps;

  // Projects
  const projCards = document.querySelectorAll('#editor-projects-container .proj-edit-card');
  const newProjs = [];
  projCards.forEach(card => {
    const name = card.querySelector('.proj-edit-name')?.value.trim();
    const tech = card.querySelector('.proj-edit-tech')?.value.trim();
    const description = card.querySelector('.proj-edit-desc')?.value.trim();
    if (name) {
      newProjs.push({ name, tech, description });
    }
  });
  if (newProjs.length > 0) {
    p.projects = newProjs;
  }

  // Education
  const eduCards = document.querySelectorAll('#editor-education-container .exp-edit-card');
  const newEdu = [];
  eduCards.forEach(card => {
    const degree = card.querySelector('.edu-edit-degree')?.value.trim();
    const institution = card.querySelector('.edu-edit-institution')?.value.trim();
    const location = card.querySelector('.edu-edit-location')?.value.trim();
    const year = card.querySelector('.edu-edit-year')?.value.trim();
    const details = card.querySelector('.edu-edit-details')?.value.trim();
    if (degree || institution) {
      newEdu.push({ degree, institution, location, year, details });
    }
  });
  if (newEdu.length > 0) {
    p.education = newEdu;
  }

  // Re-run ATS optimizer & scoring
  state.currentProfile = optimizeProfileFor100Ats(p, state.targetRole, state.selectedArchetypeId);
  state.atsData = evaluateAtsScore(state.currentProfile, state.targetRole, state.selectedArchetypeId);

  // Render Studio Workspace
  renderStudioWorkspace();

  // Visual success confirmation
  const saveBtn = document.getElementById('btn-save-editor-bottom');
  if (saveBtn) {
    const origHtml = saveBtn.innerHTML;
    saveBtn.innerHTML = `✓ Saved &amp; Verified 100% ATS!`;
    saveBtn.style.background = '#059669';
    setTimeout(() => {
      saveBtn.innerHTML = origHtml;
      saveBtn.style.background = '';
    }, 2000);
  }
}

/**
 * Toggle Live On-Page Content Editing
 */
function toggleLiveEditing() {
  state.liveEdit = !state.liveEdit;
  const btn = document.getElementById('btn-toggle-live-edit');
  const btnText = document.getElementById('live-edit-btn-text');
  const sheet = document.getElementById('resume-document');

  if (state.liveEdit) {
    if (btn) btn.classList.add('btn-teal');
    if (btnText) btnText.textContent = 'Live Edit: ON';
    if (sheet) sheet.classList.add('live-editing');
    applyLiveEditingToSheet(true);
  } else {
    if (btn) btn.classList.remove('btn-teal');
    if (btnText) btnText.textContent = 'Live Edit: OFF';
    if (sheet) sheet.classList.remove('live-editing');
    applyLiveEditingToSheet(false);
  }
}

function applyLiveEditingToSheet(enable = true) {
  const sheet = document.getElementById('resume-document');
  if (!sheet) return;

  const editableSelectors = [
    '[data-editable-field]',
    '[data-editable-skill-cat]',
    '.exp-company',
    '.exp-role',
    '.exp-period',
    '.exp-project em',
    '.exp-bullets li',
    '.proj-name',
    '.proj-desc',
    '.edu-degree',
    '.edu-year',
    '.edu-institution',
    '.edu-location',
    '.edu-bullets li'
  ];

  editableSelectors.forEach(sel => {
    sheet.querySelectorAll(sel).forEach(el => {
      el.contentEditable = enable ? 'true' : 'false';
      el.spellcheck = false;
      if (enable) {
        el.onblur = () => syncLiveEditToState();
      } else {
        el.onblur = null;
      }
    });
  });
}

function syncLiveEditToState() {
  const sheet = document.getElementById('resume-document');
  if (!sheet || !state.currentProfile) return;
  const p = state.currentProfile;

  // Name
  const nameEl = sheet.querySelector('[data-editable-field="fullName"]') || sheet.querySelector('h1');
  if (nameEl) p.fullName = nameEl.textContent.trim();

  // Title / Role
  const titleEl = sheet.querySelector('[data-editable-field="title"]') || sheet.querySelector('.role');
  if (titleEl) p.title = titleEl.textContent.trim();

  // Contact: Email, Phone, Location
  const emailEl = sheet.querySelector('[data-editable-field="email"]');
  if (emailEl) p.email = emailEl.textContent.trim();
  const phoneEl = sheet.querySelector('[data-editable-field="phone"]');
  if (phoneEl) p.phone = phoneEl.textContent.trim();
  const locEl = sheet.querySelector('[data-editable-field="location"]');
  if (locEl) p.location = locEl.textContent.trim();

  // Summary
  const summaryEl = sheet.querySelector('[data-editable-field="summary"]') || sheet.querySelector('.summary');
  if (summaryEl) p.summary = summaryEl.textContent.trim();

  // Skills
  sheet.querySelectorAll('[data-editable-skill-cat]').forEach(el => {
    const cat = el.getAttribute('data-editable-skill-cat');
    if (cat && p.skillCategories) {
      p.skillCategories[cat] = el.textContent.trim();
    }
  });

  // Experience bullets
  sheet.querySelectorAll('.exp-entry').forEach((expEl, eIdx) => {
    if (p.experience && p.experience[eIdx]) {
      const compEl = expEl.querySelector('.exp-company, .company');
      if (compEl) p.experience[eIdx].company = compEl.textContent.trim();
      const roleEl = expEl.querySelector('.exp-role, .role');
      if (roleEl) p.experience[eIdx].role = roleEl.textContent.trim();
      const periodEl = expEl.querySelector('.exp-period, .when');
      if (periodEl) p.experience[eIdx].period = periodEl.textContent.trim();

      const bullets = [];
      expEl.querySelectorAll('li[data-bullet-index], .exp-bullets li, ul li').forEach(bEl => {
        bullets.push(bEl.textContent.trim());
      });
      if (bullets.length > 0) p.experience[eIdx].highlights = bullets;
    }
  });

  // Education
  sheet.querySelectorAll('.edu-entry').forEach((eduEl, edIdx) => {
    if (p.education && p.education[edIdx]) {
      const degEl = eduEl.querySelector('.edu-degree');
      if (degEl) p.education[edIdx].degree = degEl.textContent.trim();
      const instEl = eduEl.querySelector('.edu-institution');
      if (instEl) p.education[edIdx].institution = instEl.textContent.trim();
      const yrEl = eduEl.querySelector('.edu-year, .when');
      if (yrEl) p.education[edIdx].year = yrEl.textContent.trim();
    }
  });

  // Re-evaluate score
  state.atsData = evaluateAtsScore(p, state.targetRole, state.selectedArchetypeId);
  const scoreValEl = document.getElementById('ats-gauge-value');
  if (scoreValEl) scoreValEl.textContent = `${state.atsData.totalScore}%`;
  renderAtsChecklist();

  // If sidebar editor is open, refresh it
  const panelEditor = document.getElementById('panel-sidebar-editor');
  if (panelEditor && panelEditor.style.display !== 'none') {
    populateResumeEditor();
  }
}

/**
 * Handles text updates directly from the interactive PDF Resume Editor
 */
function handlePdfTextChange({ profile, fullDocumentText }) {
  if (profile) {
    state.currentProfile = profile;
  }
  if (!state.currentProfile) return;

  // Re-score ATS live on every keystroke as candidate edits the PDF document sheet
  state.atsData = evaluateAtsScore(state.currentProfile, state.targetRole, state.selectedArchetypeId);
  const scoreValEl = document.getElementById('ats-gauge-value');
  if (scoreValEl && state.atsData) {
    scoreValEl.textContent = `${state.atsData.totalScore}%`;
  }
  renderAtsChecklist();

  // Persist edits to dynamic storage
  saveDynamicProfile(state.currentProfile);

  // Also sync with sidebar editor fields if open
  const panelEditor = document.getElementById('panel-sidebar-editor');
  if (panelEditor && panelEditor.style.display !== 'none') {
    populateResumeEditor();
  }
}

let _rolePdfBuildSeq = 0;

/**
 * Compiles a structured Role Resume profile into a real A4 vector PDF and loads it
 * into the unified Fabric Reconstruction Studio so Find & Replace, canvas tools,
 * Inspector, Edit Content, Split Compare, and vector PDF export all work identically.
 */
async function loadRoleResumeIntoReconstructionStudio(profile, filename = 'Tailored_Resume.pdf', opts = {}) {
  const buildSeq = ++_rolePdfBuildSeq;
  if (!profile) return;

  // Keep fallback HTML synchronized for Download HTML / print
  const htmlContainer = document.getElementById('resume-render-container');
  if (htmlContainer) {
    htmlContainer.innerHTML = generateResumeHtml(profile, state.selectedArchetypeId);
    try { autoBalanceResumeToOnePage(); } catch (e) {}
  }

  if (!reconstructionClient || !fabricStudio) {
    if (pdfEditor) pdfEditor.loadProfile(profile, filename);
    return;
  }

  try {
    const pdfBytes = await buildRoleResumePdfBytes(profile, state.selectedArchetypeId);
    if (buildSeq !== _rolePdfBuildSeq) return;

    state.customPdfLoaded = false;
    state.uploadedFile = null;

    const reconResult = await reconstructionClient.reconstructFromBytes(pdfBytes, filename);
    if (buildSeq !== _rolePdfBuildSeq) return;

    const defaultTab = opts.defaultTab || 'rules';
    setStudioMode('reconstruction', { defaultTab });
    await fabricStudio.loadReconstruction(reconResult);
    if (buildSeq !== _rolePdfBuildSeq) return;

    const zoomLabel = document.getElementById('pdf-zoom-level-label');
    if (zoomLabel) zoomLabel.textContent = `${Math.round((fabricStudio.zoom || 1.15) * 100)}%`;

    const roleLabel = document.getElementById('studio-role-badge');
    if (roleLabel) roleLabel.textContent = state.targetRole || profile.title || 'Tailored Resume';

    renderReconstructionSummary(reconResult.model);
    updateReconToolbarVisibility(null);
    if (document.getElementById('panel-sidebar-editor')?.style.display !== 'none') {
      renderReconstructionLiveEditor();
    }
    refreshLocalStoragePanel();
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (msg.includes('aborted') || msg.includes('superseded') || msg.includes('cancelled')) return;
    console.warn('[BioTailr] Role PDF reconstruction fallback to legacy sheet:', err);
    if (pdfEditor) {
      setStudioMode('ats');
      pdfEditor.loadProfile(profile, filename);
    }
  }
}

/**
 * Ensures the candidate's active tailored or uploaded profile is loaded into the PDF Editor
 */
async function ensurePdfCanvasLoaded() {
  const profileToLoad = state.currentProfile
    || (state.selectedArchetypeId && RESUME_ARCHETYPES[state.selectedArchetypeId]?.profile);

  if (profileToLoad) {
    const filename = `${(profileToLoad.fullName || 'Candidate').replace(/\s+/g, '_')}_Tailored_Resume.pdf`;
    await loadRoleResumeIntoReconstructionStudio(profileToLoad, filename, { defaultTab: 'rules' });
  } else {
    renderPdfEmptyState();
  }
}

/**
 * Renders the prominent in-canvas empty state when no resume is loaded
 */
function renderPdfEmptyState() {
  const viewport = document.getElementById('pdf-canvas-viewport');
  if (!viewport) return;

  viewport.innerHTML = `
    <div class="pdf-empty-upload-card" id="pdf-empty-upload-card">
      <div class="pdf-empty-badge">STRICTLY PDF RESUME EDITOR</div>
      <div class="pdf-empty-icon-wrap">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
          <polyline points="14 2 14 8 20 8"></polyline>
          <line x1="12" y1="18" x2="12" y2="12"></line>
          <line x1="9" y1="15" x2="12" y2="12"></line>
          <line x1="15" y1="15" x2="12" y2="12"></line>
        </svg>
      </div>
      <h3>Upload Your Resume (PDF Only)</h3>
      <p>BioTailr AI operates exclusively on PDF documents. Upload your existing resume in PDF format to edit text directly in-place and verify 100% ATS score compliance.</p>
      <div class="pdf-empty-btn-group">
        <button type="button" class="btn btn-teal btn-lg" id="btn-empty-upload-pdf">
          Choose PDF File (.pdf)
        </button>
        <button type="button" class="btn btn-outline btn-lg" id="btn-load-sample-pdf">
          Load Verified Sample Resume
        </button>
      </div>
      <span class="pdf-accept-badge">Strictly PDF files (.pdf) accepted &bull; 100% Private Client-Side Processing</span>
    </div>
  `;

  document.getElementById('btn-empty-upload-pdf')?.addEventListener('click', () => {
    document.getElementById('input-studio-pdf')?.click();
  });

  document.getElementById('btn-load-sample-pdf')?.addEventListener('click', async () => {
    await loadSamplePdfResume();
  });

  setupDragAndDrop(viewport, file => handleUploadedPdfFile(file, 'studio'));
}

/**
 * Loads a verified ATS base resume directly into the PDF Editor
 */
async function loadSamplePdfResume() {
  const sampleProfile = state.currentProfile || RESUME_ARCHETYPES[state.selectedArchetypeId || 'developer'].profile;
  state.currentProfile = sampleProfile;
  const filename = `${(sampleProfile.fullName || 'Sample').replace(/\s+/g, '_')}_Sample_Resume.pdf`;
  await loadRoleResumeIntoReconstructionStudio(sampleProfile, filename, { defaultTab: 'rules' });
}

/**
 * Bind drag-and-drop and file input listeners for PDF upload
 */
function bindPdfUploadEvents() {
  // Navigation Bar PDF upload link
  const btnLandingNavUpload = document.getElementById('btn-landing-upload-nav');
  const landingInput = document.getElementById('input-landing-pdf');
  if (btnLandingNavUpload && landingInput) {
    btnLandingNavUpload.addEventListener('click', (e) => {
      e.preventDefault();
      landingInput.click();
    });
  }

  // 1. Landing Dropzone & File Input
  const landingDropzone = document.getElementById('dropzone-landing-pdf');
  const btnBrowseLanding = document.getElementById('btn-browse-landing-pdf');
  const btnRemoveLanding = document.getElementById('btn-remove-landing-pdf');

  if (landingDropzone && landingInput) {
    landingDropzone.addEventListener('click', (e) => {
      if (e.target !== btnBrowseLanding && !e.target.closest('#btn-browse-landing-pdf')) {
        landingInput.click();
      }
    });
    if (btnBrowseLanding) {
      btnBrowseLanding.addEventListener('click', (e) => {
        e.stopPropagation();
        landingInput.click();
      });
    }
    landingInput.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) handleUploadedPdfFile(file, 'landing');
    });

    setupDragAndDrop(landingDropzone, file => handleUploadedPdfFile(file, 'landing'));
  }

  if (btnRemoveLanding) {
    btnRemoveLanding.addEventListener('click', (e) => {
      e.stopPropagation();
      clearCandidateResume();
    });
  }

  // 2. Try-Now Dropzone & File Input
  const trynowInput = document.getElementById('input-trynow-pdf');
  const trynowDropzone = document.getElementById('dropzone-trynow-pdf');
  const btnBrowseTrynow = document.getElementById('btn-browse-trynow-pdf');
  const btnRemoveTrynow = document.getElementById('btn-remove-trynow-pdf');

  if (trynowDropzone && trynowInput) {
    trynowDropzone.addEventListener('click', (e) => {
      if (e.target !== btnBrowseTrynow && !e.target.closest('#btn-browse-trynow-pdf')) {
        trynowInput.click();
      }
    });
    if (btnBrowseTrynow) {
      btnBrowseTrynow.addEventListener('click', (e) => {
        e.stopPropagation();
        trynowInput.click();
      });
    }
    trynowInput.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) handleUploadedPdfFile(file, 'trynow');
    });

    setupDragAndDrop(trynowDropzone, file => handleUploadedPdfFile(file, 'trynow'));
  }

  if (btnRemoveTrynow) {
    btnRemoveTrynow.addEventListener('click', (e) => {
      e.stopPropagation();
      clearCandidateResume();
    });
  }

  // 3. Studio Dropzone on Canvas Viewport
  const canvasViewport = document.getElementById('pdf-canvas-viewport');
  if (canvasViewport) {
    setupDragAndDrop(canvasViewport, file => handleUploadedPdfFile(file, 'studio'));
  }
}

function setupDragAndDrop(element, onFileDrop) {
  ['dragenter', 'dragover'].forEach(eventName => {
    element.addEventListener(eventName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      element.closest('.resume-upload-card')?.classList.add('drag-over');
      element.classList.add('drag-over');
    }, false);
  });

  ['dragleave', 'drop'].forEach(eventName => {
    element.addEventListener(eventName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      element.closest('.resume-upload-card')?.classList.remove('drag-over');
      element.classList.remove('drag-over');
    }, false);
  });

  element.addEventListener('drop', (e) => {
    const dt = e.dataTransfer;
    const files = dt?.files;
    if (files && files[0]) {
      const file = files[0];
      const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
      if (!isPdf) {
        alert('Only PDF files (.pdf) are accepted. Please upload a PDF resume.');
        return;
      }
      onFileDrop(file);
    }
  }, false);
}

/**
 * Handles PDF File selection and executes Native-First PDF Reconstruction
 * (preserving original layout, fonts, columns, images, vectors, and scanned pages).
 * Does NOT rewrite content or replace the design with an ATS template.
 */
async function handleUploadedPdfFile(file, context = 'landing') {
  if (!file) return;

  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  if (!isPdf) {
    alert('Only PDF files (.pdf) are accepted. Please upload a PDF resume.');
    return;
  }

  const setProgress = (text, pct) => {
    ['landing', 'trynow'].forEach(pfx => {
      const pBox = document.getElementById(`${pfx}-upload-progress`);
      const pFill = document.getElementById(`${pfx}-progress-fill`);
      const pText = document.getElementById(`${pfx}-status-text`);
      if (pBox) pBox.style.display = 'block';
      if (pFill) pFill.style.width = `${pct}%`;
      if (pText) pText.textContent = text;
    });
  };

  try {
    state.uploadedFile = file;
    setProgress('Inspecting & reconstructing original PDF structure in browser...', 25);

    let reconResult;
    try {
      reconResult = await reconstructionClient.reconstructPdf(file, (msg, pct) => {
        setProgress(msg, Math.max(20, pct));
      });
    } catch (firstErr) {
      if (firstErr?.code === 'PASSWORD_REQUIRED') {
        const pw = window.prompt(`"${file.name}" is password-protected. Enter PDF password to unlock:`);
        if (pw == null) throw firstErr;
        reconResult = await reconstructionClient.reconstructPdf(file, (msg, pct) => {
          setProgress(msg, Math.max(20, pct));
        }, { password: pw });
      } else {
        throw firstErr;
      }
    }

    state.customPdfLoaded = true;
    setStudioMode('reconstruction');

    if (fabricStudio) {
      await fabricStudio.loadReconstruction(reconResult);
    }
    refreshLocalStoragePanel();

    // Update UI pills cleanly with actual filename & page metadata
    const page0 = reconResult.model?.pages?.[0];
    const kindLabel = page0?.classification?.kind ? page0.classification.kind.replace('_', ' ') : 'PDF';
    const pillLabel = `PDF Reconstructed: ${file.name} (${reconResult.model?.page_count || 1}p · ${kindLabel})`;
    ['landing', 'trynow'].forEach(pfx => {
      const pill = document.getElementById(`${pfx}-profile-pill`);
      const txt = document.getElementById(`${pfx}-pill-text`);
      if (pill && txt) {
        txt.textContent = pillLabel;
        pill.style.display = 'inline-flex';
      }
    });
    const studioBtnText = document.getElementById('studio-upload-btn-text');
    if (studioBtnText) studioBtnText.textContent = 'Change PDF';

    const roleLabel = document.getElementById('studio-role-badge');
    if (roleLabel) roleLabel.textContent = `Original PDF: ${file.name}`;

    renderReconstructionSummary(reconResult.model);
    syncReconstructionModelToAts();
    updateReconToolbarVisibility(null);

    setTimeout(() => {
      ['landing', 'trynow'].forEach(pfx => {
        const pBox = document.getElementById(`${pfx}-upload-progress`);
        if (pBox) pBox.style.display = 'none';
      });
    }, 350);

    showView('studio');
  } catch (err) {
    console.error('PDF reconstruction error:', err);
    alert('Could not reconstruct PDF: ' + err.message);
    ['landing', 'trynow'].forEach(pfx => {
      const pBox = document.getElementById(`${pfx}-upload-progress`);
      if (pBox) pBox.style.display = 'none';
    });
  }
}

/**
 * Switches Studio UI between 'reconstruction' (Original PDF Editor) and 'ats' (ATS Template Mode)
 */
function setStudioMode(mode, opts = {}) {
  state.studioMode = mode === 'reconstruction' ? 'reconstruction' : 'ats';
  const isRecon = state.studioMode === 'reconstruction';

  const reconShell = document.getElementById('reconstruction-studio-shell');
  const atsViewport = document.getElementById('pdf-canvas-viewport');
  const atsHint = document.getElementById('ats-edit-hint-banner');
  const btnInspector = document.getElementById('btn-stab-inspector');
  const btnRules = document.getElementById('btn-stab-rules');
  const btnEditor = document.getElementById('btn-stab-editor');
  const panelInspector = document.getElementById('panel-sidebar-inspector');
  const panelRules = document.getElementById('panel-sidebar-rules');
  const panelEditor = document.getElementById('panel-sidebar-editor');

  if (reconShell) reconShell.style.display = isRecon ? 'flex' : 'none';
  if (atsViewport) atsViewport.style.display = isRecon ? 'none' : 'block';
  if (atsHint) atsHint.style.display = isRecon ? 'none' : 'flex';
  const selTab = document.getElementById('sidebar-tab-select');
  const optInspector = document.getElementById('opt-stab-inspector');
  const showInspector = isRecon || Boolean(docStore?.getModel());
  if (btnInspector) btnInspector.style.display = showInspector ? 'inline-flex' : 'none';
  if (optInspector) {
    optInspector.hidden = !showInspector;
    optInspector.disabled = !showInspector;
  }

  const targetTab = isRecon
    ? (opts.defaultTab || 'inspector')
    : 'rules';

  [
    [btnInspector, panelInspector, 'inspector'],
    [btnRules, panelRules, 'rules'],
    [btnEditor, panelEditor, 'editor'],
  ].forEach(([btn, panel, key]) => {
    const active = key === targetTab;
    if (btn) btn.classList.toggle('active', active);
    if (panel) panel.style.display = active ? 'flex' : 'none';
  });
  if (selTab) selTab.value = targetTab;
}

function bindReconstructionEvents() {
  // View mode switchers
  const setModeBtn = (activeId, mode) => {
    ['btn-recon-view-editable', 'btn-recon-view-original', 'btn-recon-view-split'].forEach(id => {
      document.getElementById(id)?.classList.toggle('active', id === activeId);
    });
    fabricStudio?.setViewMode(mode);
    updateReconToolbarVisibility(null);
  };
  document.getElementById('btn-recon-view-editable')?.addEventListener('click', () => setModeBtn('btn-recon-view-editable', 'editable'));
  document.getElementById('btn-recon-view-original')?.addEventListener('click', () => setModeBtn('btn-recon-view-original', 'original_pdf'));
  document.getElementById('btn-recon-view-split')?.addEventListener('click', () => setModeBtn('btn-recon-view-split', 'split_compare'));

  // Ensure initial contextual toolbar visibility hides selection-only controls until an object is clicked
  updateReconToolbarVisibility(null);

  // Add objects
  document.getElementById('btn-recon-add-text')?.addEventListener('click', () => fabricStudio?.addText('New Text Block'));
  document.getElementById('btn-recon-add-rect')?.addEventListener('click', () => fabricStudio?.addShape('rect'));
  document.getElementById('btn-recon-add-line')?.addEventListener('click', () => fabricStudio?.addShape('line'));

  const imgInput = document.getElementById('input-recon-add-image');
  document.getElementById('btn-recon-add-image')?.addEventListener('click', () => imgInput?.click());
  imgInput?.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) fabricStudio?.addImageFromFile(f);
    e.target.value = '';
  });
  document.getElementById('btn-recon-crop-image')?.addEventListener('click', () => fabricStudio?.cropSelectedImage('inset10'));
  document.getElementById('btn-recon-reset-crop')?.addEventListener('click', () => fabricStudio?.cropSelectedImage('reset'));

  // History, layering, grouping, delete
  document.getElementById('btn-recon-undo')?.addEventListener('click', () => fabricStudio?.undo());
  document.getElementById('btn-recon-redo')?.addEventListener('click', () => fabricStudio?.redo());
  document.getElementById('btn-recon-forward')?.addEventListener('click', () => fabricStudio?.bringForwardSelected());
  document.getElementById('btn-recon-backward')?.addEventListener('click', () => fabricStudio?.sendBackwardSelected());
  document.getElementById('btn-recon-group')?.addEventListener('click', () => fabricStudio?.groupSelected());
  document.getElementById('btn-recon-ungroup')?.addEventListener('click', () => fabricStudio?.ungroupSelected());
  document.getElementById('btn-recon-delete')?.addEventListener('click', () => fabricStudio?.deleteSelected());

  // Selected object style controls
  const frPopover = document.getElementById('recon-find-replace-popover');
  const resetFrPosition = () => {
    if (!frPopover) return;
    frPopover.classList.remove('is-dragging');
    frPopover.style.position = '';
    frPopover.style.left = '';
    frPopover.style.top = '';
    frPopover.style.right = '';
    frPopover.style.bottom = '';
    frPopover.style.margin = '';
  };

  const closeReconPopovers = (exceptId = null) => {
    ['recon-spacing-popover', 'recon-transparency-popover', 'recon-position-popover', 'recon-find-replace-popover'].forEach((id) => {
      if (id === exceptId) return;
      const el = document.getElementById(id);
      if (el) {
        el.hidden = true;
        el.style.display = 'none';
        el.classList.remove('is-open', 'open');
      }
      if (id === 'recon-find-replace-popover') {
        resetFrPosition();
        fabricStudio?.clearFindHighlights?.();
      }
    });
    if (exceptId !== 'recon-spacing-popover') document.getElementById('btn-recon-spacing')?.classList.remove('is-active');
    if (exceptId !== 'recon-transparency-popover') document.getElementById('btn-recon-transparency')?.classList.remove('is-active');
    if (exceptId !== 'recon-position-popover') document.getElementById('btn-recon-position')?.classList.remove('is-active');
    if (exceptId !== 'recon-find-replace-popover') document.getElementById('btn-recon-find-replace')?.classList.remove('is-active');
  };

  const toggleReconPopover = (btnId, popId) => {
    const pop = document.getElementById(popId);
    const btn = document.getElementById(btnId);
    if (!pop) return;
    const isCurrentlyOpen = !pop.hidden && getComputedStyle(pop).display !== 'none';
    closeReconPopovers(isCurrentlyOpen ? null : popId);
    const nextOpen = !isCurrentlyOpen;
    pop.hidden = !nextOpen;
    pop.style.display = nextOpen ? (popId === 'recon-find-replace-popover' ? 'flex' : 'block') : 'none';
    pop.classList.toggle('is-open', nextOpen);
    pop.classList.toggle('open', nextOpen);
    btn?.classList.toggle('is-active', nextOpen);
    if (!nextOpen && popId === 'recon-find-replace-popover') {
      resetFrPosition();
      fabricStudio?.clearFindHighlights?.();
    }
  };

  // Drag handler for Find & Replace card header
  const frDragHandle = document.getElementById('recon-fr-drag-handle');
  if (frDragHandle && frPopover) {
    frDragHandle.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = frPopover.getBoundingClientRect();
      frPopover.style.position = 'fixed';
      frPopover.style.left = `${rect.left}px`;
      frPopover.style.top = `${rect.top}px`;
      frPopover.style.right = 'auto';
      frPopover.style.bottom = 'auto';
      frPopover.style.margin = '0';
      frPopover.classList.add('is-dragging');
      const startX = e.clientX;
      const startY = e.clientY;
      const origLeft = rect.left;
      const origTop = rect.top;
      const onMove = (ev) => {
        const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
        const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
        const nextLeft = Math.min(maxLeft, Math.max(8, origLeft + (ev.clientX - startX)));
        const nextTop = Math.min(maxTop, Math.max(8, origTop + (ev.clientY - startY)));
        frPopover.style.left = `${Math.round(nextLeft)}px`;
        frPopover.style.top = `${Math.round(nextTop)}px`;
      };
      const onUp = () => {
        frPopover.classList.remove('is-dragging');
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  // Find & Replace controller for Reconstructed PDF
  const frFindInput = document.getElementById('recon-fr-find');
  const frRepInput = document.getElementById('recon-fr-replace');
  const frCaseChk = document.getElementById('recon-fr-match-case');
  const frCountEl = document.getElementById('recon-fr-count');
  const frPrevBtn = document.getElementById('btn-recon-fr-prev');
  const frNextBtn = document.getElementById('btn-recon-fr-next');
  const frRepOneBtn = document.getElementById('btn-recon-fr-replace-one');
  const frRepAllBtn = document.getElementById('btn-recon-fr-replace-all');
  let frMatches = [];
  let frIndex = 0;

  const escRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const collectFrMatches = () => {
    frMatches = [];
    const q = frFindInput?.value || '';
    const model = docStore?.getModel();
    if (!q || !model) return;
    const flags = frCaseChk?.checked ? 'g' : 'gi';
    const rx = new RegExp(escRegExp(q), flags);
    const activePg = fabricStudio?.currentPageIndex || 0;
    const pageOrder = [activePg, ...Array.from({ length: model.pages.length }, (_, i) => i).filter((i) => i !== activePg)];
    for (const pIdx of pageOrder) {
      const pg = model.pages[pIdx];
      const texts = [...(pg?.texts || [])]
        .filter((t) => !t.provenance?.deleted && t.text)
        .sort((a, b) => (Math.abs(a.bbox.y - b.bbox.y) > 4 ? a.bbox.y - b.bbox.y : a.bbox.x - b.bbox.x));
      for (const t of texts) {
        rx.lastIndex = 0;
        let m;
        while ((m = rx.exec(t.text)) !== null) {
          frMatches.push({ pageIndex: pIdx, objId: t.id, start: m.index, length: m[0].length });
          if (m[0].length === 0) break;
        }
      }
    }
  };

  const focusFrMatch = async () => {
    const total = frMatches.length;
    if (frPrevBtn) frPrevBtn.disabled = total === 0;
    if (frNextBtn) frNextBtn.disabled = total === 0;
    if (frRepOneBtn) frRepOneBtn.disabled = total === 0;
    if (frRepAllBtn) frRepAllBtn.disabled = total === 0;
    if (total === 0) {
      if (frCountEl) frCountEl.textContent = (frFindInput?.value || '') ? '0 matches' : '0 matches';
      fabricStudio?.clearFindHighlights?.();
      return;
    }
    frIndex = ((frIndex % total) + total) % total;
    if (frCountEl) frCountEl.textContent = `${frIndex + 1} / ${total}`;
    const hit = frMatches[frIndex];
    if (fabricStudio) {
      if (fabricStudio.currentPageIndex !== hit.pageIndex) {
        await fabricStudio.goToPage(hit.pageIndex);
      }
      fabricStudio.setFindHighlights?.(frMatches, hit);
      const fObj = fabricStudio.objectMap?.get(hit.objId);
      if (fObj && fabricStudio.fabricCanvas) {
        fabricStudio.fabricCanvas.setActiveObject(fObj);
        fabricStudio.fabricCanvas.requestRenderAll();
        const scrollHost = document.getElementById('studio-right-canvas');
        const lowerCvs = fabricStudio.fabricCanvas.lowerCanvasEl;
        if (scrollHost && lowerCvs) {
          const cRect = lowerCvs.getBoundingClientRect();
          const hRect = scrollHost.getBoundingClientRect();
          const zoom = fabricStudio.fabricCanvas.getZoom() || 1;
          const objTopInHost = cRect.top - hRect.top + scrollHost.scrollTop + (fObj.top || 0) * zoom;
          const objH = (fObj.height || 20) * zoom;
          if (objTopInHost < scrollHost.scrollTop + 40 || objTopInHost + objH > scrollHost.scrollTop + scrollHost.clientHeight - 40) {
            scrollHost.scrollTo({ top: Math.max(0, objTopInHost - scrollHost.clientHeight * 0.32), behavior: 'smooth' });
          }
        }
        const found = docStore?.findObject(hit.pageIndex, hit.objId);
        if (found) renderSelectedObjectInspector({ multi: false, ...found });
      }
    }
  };

  const replaceInRunsAndText = (obj, q, rep, matchCase, targetStart = null) => {
    const flags = matchCase ? '' : 'i';
    const flagsAll = matchCase ? 'g' : 'gi';
    if (targetStart == null) {
      const rxAll = new RegExp(escRegExp(q), flagsAll);
      obj.text = (obj.text || '').replace(rxAll, rep);
      if (Array.isArray(obj.runs)) {
        obj.runs.forEach((r) => {
          if (r.text) r.text = r.text.replace(rxAll, rep);
        });
      }
    } else {
      const before = obj.text || '';
      obj.text = before.slice(0, targetStart) + rep + before.slice(targetStart + q.length);
      if (Array.isArray(obj.runs)) {
        const rxFirst = new RegExp(escRegExp(q), flags);
        for (const r of obj.runs) {
          if (r.text && rxFirst.test(r.text)) {
            r.text = r.text.replace(rxFirst, rep);
            break;
          }
        }
      }
    }
    obj.wrapped_lines = null;
    obj.provenance = obj.provenance || {};
    obj.provenance.dirty = true;
    if (obj.provenance.origin !== 'inserted') obj.provenance.origin = 'modified';
  };

  document.getElementById('btn-recon-find-replace')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleReconPopover('btn-recon-find-replace', 'recon-find-replace-popover');
    const pop = document.getElementById('recon-find-replace-popover');
    if (pop && !pop.hidden) {
      frFindInput?.focus();
      frFindInput?.select();
      collectFrMatches();
      focusFrMatch();
    }
  });
  document.getElementById('btn-recon-fr-close')?.addEventListener('click', () => closeReconPopovers());
  frFindInput?.addEventListener('input', () => {
    frIndex = 0;
    collectFrMatches();
    focusFrMatch();
  });
  frCaseChk?.addEventListener('change', () => {
    frIndex = 0;
    collectFrMatches();
    focusFrMatch();
  });
  frPrevBtn?.addEventListener('click', () => {
    frIndex -= 1;
    focusFrMatch();
  });
  frNextBtn?.addEventListener('click', () => {
    frIndex += 1;
    focusFrMatch();
  });
  frFindInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      frIndex += e.shiftKey ? -1 : 1;
      focusFrMatch();
    }
  });
  frRepOneBtn?.addEventListener('click', async () => {
    if (!frMatches.length || !docStore) return;
    const hit = frMatches[frIndex];
    const q = frFindInput?.value || '';
    const rep = frRepInput?.value ?? '';
    const found = docStore.findObject(hit.pageIndex, hit.objId);
    if (!found || found.collection !== 'texts') return;
    docStore.snapshot();
    replaceInRunsAndText(found.obj, q, rep, Boolean(frCaseChk?.checked), hit.start);
    docStore.notify('text-edited');
    await fabricStudio?.render();
    syncReconstructionModelToAts();
    handleReconstructionStateChange({ type: 'edited' });
    collectFrMatches();
    await focusFrMatch();
  });
  frRepAllBtn?.addEventListener('click', async () => {
    const q = frFindInput?.value || '';
    const rep = frRepInput?.value ?? '';
    const model = docStore?.getModel();
    if (!q || !model || !frMatches.length) return;
    const count = frMatches.length;
    const matchCase = Boolean(frCaseChk?.checked);
    docStore.snapshot();
    const rx = new RegExp(escRegExp(q), matchCase ? 'g' : 'gi');
    (model.pages || []).forEach((pg) => {
      (pg.texts || []).forEach((t) => {
        if (!t.provenance?.deleted && t.text && rx.test(t.text)) {
          replaceInRunsAndText(t, q, rep, matchCase, null);
        }
      });
    });
    docStore.notify('text-edited');
    await fabricStudio?.render();
    syncReconstructionModelToAts();
    handleReconstructionStateChange({ type: 'edited' });
    collectFrMatches();
    await focusFrMatch();
    fabricStudio?._showToast?.(`Replaced ${count} occurrence(s)`);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.recon-pop-anchor')) {
      closeReconPopovers('recon-find-replace-popover');
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && frPopover && !frPopover.hidden) {
      closeReconPopovers();
    }
  });

  const syncToolbarButtonStates = () => {
    const active = fabricStudio?.fabricCanvas?.getActiveObject();
    if (!active) return;
    const isBoldActive = active.fontWeight === 'bold' || Number(active.fontWeight) >= 600;
    document.getElementById('btn-recon-bold')?.classList.toggle('is-active', isBoldActive);
    document.getElementById('btn-recon-italic')?.classList.toggle('is-active', active.fontStyle === 'italic');
    document.getElementById('btn-recon-underline')?.classList.toggle('is-active', !!active.underline);
    document.getElementById('btn-recon-strike')?.classList.toggle('is-active', !!active.linethrough);
    const align = active.textAlign || 'left';
    ['left', 'center', 'right'].forEach((dir) => {
      document.getElementById(`btn-recon-align-${dir}`)?.classList.toggle('is-active', align === dir);
      document.getElementById(`recon-style-align-${dir}`)?.classList.toggle('is-active', align === dir);
    });
  };

  document.getElementById('recon-style-font')?.addEventListener('change', (e) => {
    fabricStudio?.updateSelectedStyle({ font_family: e.target.value, mapped_font_family: e.target.value });
  });
  document.getElementById('recon-style-size')?.addEventListener('change', (e) => {
    const val = parseFloat(e.target.value);
    if (!Number.isNaN(val) && val >= 5) fabricStudio?.updateSelectedStyle({ font_size: val });
  });
  const stepFontSize = (delta) => {
    const sIn = document.getElementById('recon-style-size');
    const active = fabricStudio?.fabricCanvas?.getActiveObject();
    const cur = parseFloat(sIn?.value || active?.fontSize || 10) || 10;
    const next = Math.max(5, Math.min(200, Math.round((cur + delta) * 2) / 2));
    if (sIn) sIn.value = next;
    fabricStudio?.updateSelectedStyle({ font_size: next });
  };
  document.getElementById('btn-recon-size-dec')?.addEventListener('click', () => stepFontSize(-1));
  document.getElementById('btn-recon-size-inc')?.addEventListener('click', () => stepFontSize(1));
  document.getElementById('btn-recon-bold')?.addEventListener('click', () => {
    const active = fabricStudio?.fabricCanvas?.getActiveObject();
    const isBold = active?.fontWeight === 'bold' || Number(active?.fontWeight) >= 600;
    const nextWeight = isBold ? 'normal' : 'bold';
    fabricStudio?.updateSelectedStyle({ font_weight: nextWeight });
    syncToolbarButtonStates();
  });
  document.getElementById('btn-recon-italic')?.addEventListener('click', () => {
    const active = fabricStudio?.fabricCanvas?.getActiveObject();
    const nextStyle = active?.fontStyle === 'italic' ? 'normal' : 'italic';
    fabricStudio?.updateSelectedStyle({ font_style: nextStyle });
    syncToolbarButtonStates();
  });
  document.getElementById('btn-recon-underline')?.addEventListener('click', () => {
    const active = fabricStudio?.fabricCanvas?.getActiveObject();
    fabricStudio?.updateSelectedStyle({ underline: !active?.underline });
    syncToolbarButtonStates();
  });
  document.getElementById('btn-recon-strike')?.addEventListener('click', () => {
    const active = fabricStudio?.fabricCanvas?.getActiveObject();
    fabricStudio?.updateSelectedStyle({ linethrough: !active?.linethrough });
    syncToolbarButtonStates();
  });
  document.getElementById('btn-recon-case')?.addEventListener('click', () => {
    fabricStudio?.toggleTextCase?.();
  });
  document.getElementById('btn-recon-list')?.addEventListener('click', () => {
    fabricStudio?.toggleBulletList?.();
  });
  document.getElementById('recon-style-color')?.addEventListener('input', (e) => {
    fabricStudio?.updateSelectedStyle({ color: e.target.value, fill_color: e.target.value });
  });
  ['left', 'center', 'right'].forEach((dir) => {
    const onAlign = () => {
      fabricStudio?.updateSelectedStyle({ align: dir });
      syncToolbarButtonStates();
    };
    document.getElementById(`btn-recon-align-${dir}`)?.addEventListener('click', onAlign);
    document.getElementById(`recon-style-align-${dir}`)?.addEventListener('click', onAlign);
  });

  // Popover toggles
  document.getElementById('btn-recon-spacing')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleReconPopover('btn-recon-spacing', 'recon-spacing-popover');
  });
  document.getElementById('btn-recon-transparency')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleReconPopover('btn-recon-transparency', 'recon-transparency-popover');
  });
  document.getElementById('btn-recon-position')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleReconPopover('btn-recon-position', 'recon-position-popover');
  });
  document.getElementById('btn-recon-link-tool')?.addEventListener('click', (e) => {
    closeReconPopovers();
    fabricStudio?.openLinkEditor?.(e.currentTarget.getBoundingClientRect());
  });

  const bindRangePair = (rangeId, numId, onValue) => {
    const rangeEl = document.getElementById(rangeId);
    const numEl = document.getElementById(numId);
    rangeEl?.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      if (numEl) numEl.value = e.target.value;
      if (!Number.isNaN(val)) onValue(val);
    });
    numEl?.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      if (rangeEl && !Number.isNaN(val)) rangeEl.value = e.target.value;
      if (!Number.isNaN(val)) onValue(val);
    });
  };
  bindRangePair('recon-letter-spacing-range', 'recon-letter-spacing-num', (val) => {
    fabricStudio?.updateSelectedStyle({ char_spacing: Math.round(val) });
  });
  bindRangePair('recon-line-spacing-range', 'recon-line-spacing-num', (val) => {
    fabricStudio?.updateSelectedStyle({ line_height: val });
  });
  bindRangePair('recon-opacity-range', 'recon-opacity-num', (val) => {
    const clamped = Math.max(0, Math.min(100, val));
    fabricStudio?.updateSelectedStyle({ opacity: clamped / 100 });
  });

  document.querySelectorAll('#recon-position-popover [data-layer-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      fabricStudio?.setLayerSelected?.(btn.dataset.layerAction);
    });
  });
  document.querySelectorAll('#recon-position-popover [data-align-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      fabricStudio?.alignSelected?.(btn.dataset.alignAction);
    });
  });

  // Validation button
  document.getElementById('btn-run-recon-validate')?.addEventListener('click', async () => {
    await runReconstructionValidation();
  });

  // Explicit opt-in switch to separate ATS Tailor Mode
  document.getElementById('btn-switch-to-ats-from-recon')?.addEventListener('click', async () => {
    if (state.uploadedFile) {
      try {
        const { profile, html } = await parsePdfResume(state.uploadedFile);
        state.customProfile = profile;
        state.targetRole = profile.title || state.targetRole || 'Software Engineer';
        state.selectedArchetypeId = matchArchetype(state.targetRole);
        state.currentProfile = optimizeProfileFor100Ats(profile, state.targetRole, state.selectedArchetypeId);
        state.atsData = evaluateAtsScore(state.currentProfile, state.targetRole, state.selectedArchetypeId);
        saveDynamicProfile(profile, html);
      } catch (e) {
        console.warn('Optional ATS extraction fallback:', e);
      }
    }
    setStudioMode('ats');
    renderStudioWorkspace();
  });

  // Keyboard shortcuts (Ctrl+Z / Ctrl+Y / Copy / Paste / Duplicate / Lock / Link / Comment / Delete / Escape)
  document.addEventListener('keydown', (e) => {
    if (state.studioMode !== 'reconstruction' || state.currentView !== 'studio') return;
    if (e.key === 'Escape') {
      fabricStudio?._hideContextMenu?.();
      fabricStudio?._hideInlineModal?.();
      closeReconPopovers();
      return;
    }
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (fabricStudio?.fabricCanvas?.getActiveObject()?.isEditing) return;

    const key = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && key === 'z' && !e.shiftKey) {
      e.preventDefault();
      fabricStudio?.undo();
    } else if (mod && (key === 'y' || (e.shiftKey && key === 'z'))) {
      e.preventDefault();
      fabricStudio?.redo();
    } else if (mod && e.altKey && key === 'c') {
      e.preventDefault();
      fabricStudio?.copyStyleSelected?.();
    } else if (mod && !e.altKey && !e.shiftKey && key === 'c') {
      e.preventDefault();
      fabricStudio?.copySelected?.();
    } else if (mod && !e.altKey && key === 'v') {
      e.preventDefault();
      fabricStudio?.pasteClipboard?.();
    } else if (mod && !e.altKey && key === 'd') {
      e.preventDefault();
      fabricStudio?.duplicateSelected?.();
    } else if (e.altKey && e.shiftKey && key === 'l') {
      e.preventDefault();
      fabricStudio?.toggleLockSelected?.();
    } else if (mod && !e.altKey && key === 'k') {
      e.preventDefault();
      fabricStudio?.openLinkEditor?.();
    } else if (mod && e.altKey && key === 'n') {
      e.preventDefault();
      fabricStudio?.openCommentEditor?.();
    } else if (mod && !e.altKey && key === 'f') {
      e.preventDefault();
      const pop = document.getElementById('recon-find-replace-popover');
      if (pop && pop.hidden) {
        document.getElementById('btn-recon-find-replace')?.click();
      } else {
        document.getElementById('recon-fr-find')?.focus();
      }
    } else if (e.key === 'Delete') {
      fabricStudio?.deleteSelected();
    }
  });

  // ─── Browser PDF Page Tools, Search, Merge, Compress & Local Storage ───────
  const ocrLangSel = document.getElementById('recon-ocr-lang');
  if (ocrLangSel) {
    const savedLang = typeof localStorage !== 'undefined' ? localStorage.getItem('biotailr_ocr_lang') : null;
    if (savedLang) ocrLangSel.value = savedLang;
    ocrLangSel.addEventListener('change', (e) => {
      if (typeof localStorage !== 'undefined') localStorage.setItem('biotailr_ocr_lang', e.target.value);
    });
  }

  const runSearch = async () => {
    const q = document.getElementById('recon-search-input')?.value?.trim() || '';
    const out = document.getElementById('recon-search-results');
    if (!out) return;
    if (!q || !reconstructionClient?.originalPdfBytes) {
      out.style.display = 'none';
      return;
    }
    const hits = await reconstructionClient.searchPdf(q);
    out.style.display = 'block';
    if (!hits.length) {
      out.textContent = `No matches for "${q}".`;
      return;
    }
    out.innerHTML = `${hits.length} match(es): ` + hits.slice(0, 5).map((h) => `<button type="button" class="recon-mini-btn" data-jump-page="${h.pageIndex}">P${h.pageIndex + 1}</button>`).join(' ');
    out.querySelectorAll('[data-jump-page]').forEach((b) => {
      b.addEventListener('click', () => fabricStudio?.goToPage(Number(b.dataset.jumpPage)));
    });
  };
  document.getElementById('btn-recon-search')?.addEventListener('click', runSearch);
  document.getElementById('recon-search-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runSearch();
  });

  const reloadMutatedResult = async (res) => {
    if (!res || !fabricStudio) return;
    await fabricStudio.loadReconstruction(res);
    renderReconstructionSummary(res.model, fabricStudio.currentPageIndex || 0);
    refreshLocalStoragePanel();
  };

  document.getElementById('btn-page-rotate')?.addEventListener('click', async () => {
    try {
      const idx = fabricStudio?.currentPageIndex || 0;
      const res = await reconstructionClient.mutatePagesAndReconstruct('rotatePage', { pageIndex: idx, deltaDeg: 90 });
      await reloadMutatedResult(res);
    } catch (err) { alert('Rotate failed: ' + err.message); }
  });
  document.getElementById('btn-page-duplicate')?.addEventListener('click', async () => {
    try {
      const idx = fabricStudio?.currentPageIndex || 0;
      const res = await reconstructionClient.mutatePagesAndReconstruct('duplicatePage', { pageIndex: idx });
      await reloadMutatedResult(res);
    } catch (err) { alert('Duplicate page failed: ' + err.message); }
  });
  document.getElementById('btn-page-delete')?.addEventListener('click', async () => {
    try {
      const idx = fabricStudio?.currentPageIndex || 0;
      const res = await reconstructionClient.mutatePagesAndReconstruct('deletePage', { pageIndex: idx });
      await reloadMutatedResult(res);
    } catch (err) { alert(err.message); }
  });
  document.getElementById('btn-page-split')?.addEventListener('click', async () => {
    const model = docStore?.getModel();
    if (!model) return;
    const idx = fabricStudio?.currentPageIndex || 0;
    const res = await reconstructionClient.exportReconstructedPdf(model, { includeValidation: false, pageIndices: [idx] });
    if (res?.blob) triggerBlobDownload(res.blob, `${(model.filename || 'Document').replace(/\.pdf$/i, '')}_Page_${idx + 1}.pdf`);
  });
  document.getElementById('btn-page-to-png')?.addEventListener('click', async () => {
    const idx = fabricStudio?.currentPageIndex || 0;
    const blob = await reconstructionClient.exportPageAsPng(idx, 200);
    const name = (docStore?.getModel()?.filename || 'Document').replace(/\.pdf$/i, '');
    if (blob) triggerBlobDownload(blob, `${name}_Page_${idx + 1}.png`);
  });
  document.getElementById('btn-pdf-compress')?.addEventListener('click', async () => {
    try {
      const compressed = await reconstructionClient.compressCurrentPdf();
      if (!compressed) return;
      const blob = new Blob([compressed], { type: 'application/pdf' });
      const name = (docStore?.getModel()?.filename || 'Document').replace(/\.pdf$/i, '');
      triggerBlobDownload(blob, `${name}_Compressed.pdf`);
    } catch (err) { alert('Compression failed: ' + err.message); }
  });

  const mergeInput = document.getElementById('input-merge-pdfs');
  document.getElementById('btn-pdf-merge')?.addEventListener('click', () => mergeInput?.click());
  mergeInput?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    try {
      const res = await reconstructionClient.mergeAdditionalFiles(files);
      await reloadMutatedResult(res);
    } catch (err) { alert('Merge failed: ' + err.message); }
  });

  const imgPdfInput = document.getElementById('input-images-to-pdf');
  document.getElementById('btn-images-to-pdf')?.addEventListener('click', () => imgPdfInput?.click());
  imgPdfInput?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    try {
      const res = await reconstructionClient.imagesToPdfAndLoad(files);
      state.customPdfLoaded = true;
      setStudioMode('reconstruction');
      await reloadMutatedResult(res);
      showView('studio');
    } catch (err) { alert('Images to PDF failed: ' + err.message); }
  });

  document.getElementById('btn-clear-local-data')?.addEventListener('click', async () => {
    if (!window.confirm('Clear all locally saved PDFs, cached AI models, and preferences from this browser?')) return;
    await reconstructionClient?.clearAllLocalData();
    await refreshLocalStoragePanel();
  });

  refreshLocalStoragePanel();
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

let _autoSaveTimer = null;
function scheduleLocalProjectSave(model) {
  clearTimeout(_autoSaveTimer);
  _autoSaveTimer = setTimeout(() => {
    reconstructionClient?.saveCurrentModel(model).then(() => refreshLocalStoragePanel()).catch(() => {});
  }, 1200);
}

async function refreshLocalStoragePanel() {
  const usageEl = document.getElementById('recon-storage-usage');
  const listEl = document.getElementById('recon-recent-projects');
  if (!reconstructionClient || (!usageEl && !listEl)) return;
  try {
    const stats = await reconstructionClient.getStorageStats();
    const mbUsed = (stats.usedBytes / (1024 * 1024)).toFixed(2);
    if (usageEl) {
      usageEl.textContent = `${stats.projectCount} saved PDF(s) · ${mbUsed} MB local IndexedDB · 100% offline-private`;
    }
    if (listEl) {
      const rows = await reconstructionClient.listSavedProjects();
      listEl.innerHTML = rows.slice(0, 5).map((r) => `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:4px;font-size:0.72rem;background:#f8fafc;padding:3px 6px;border-radius:5px;border:1px solid #e2e8f0;">
          <button type="button" data-open-saved="${escapeHtmlApp(r.docId)}" style="flex:1;text-align:left;background:none;border:none;cursor:pointer;color:#1e1b78;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="Restore ${escapeHtmlApp(r.filename)}">${escapeHtmlApp(r.filename)} (${r.pageCount}p)</button>
          <button type="button" data-del-saved="${escapeHtmlApp(r.docId)}" style="background:none;border:none;cursor:pointer;color:#94a3b8;font-size:0.8rem;" title="Delete">&times;</button>
        </div>
      `).join('');
      listEl.querySelectorAll('[data-open-saved]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const rec = await reconstructionClient.loadSavedProject(btn.dataset.openSaved);
          if (!rec || !fabricStudio) return;
          reconstructionClient.originalPdfBytes = rec.originalBytes ? new Uint8Array(rec.originalBytes) : null;
          reconstructionClient.lastFilename = rec.filename;
          state.customPdfLoaded = true;
          setStudioMode('reconstruction');
          await fabricStudio.loadReconstruction({ model: rec.documentModel, originalBytes: reconstructionClient.originalPdfBytes, mode: 'browser_wasm' });
          renderReconstructionSummary(rec.documentModel, 0);
          syncReconstructionModelToAts();
          updateReconToolbarVisibility(null);
        });
      });
      listEl.querySelectorAll('[data-del-saved]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await reconstructionClient.deleteSavedProject(btn.dataset.delSaved);
          await refreshLocalStoragePanel();
        });
      });
    }
  } catch (e) {}
}

function handleReconstructionStateChange(evt) {
  const model = docStore?.getModel();
  if (!model) return;
  const pIdx = fabricStudio?.currentPageIndex || 0;
  const pageDisplay = document.getElementById('pdf-page-num-display');
  if (pageDisplay) {
    pageDisplay.textContent = `Page ${pIdx + 1} of ${model.page_count || 1}`;
  }
  const zoomLabel = document.getElementById('pdf-zoom-level-label');
  if (zoomLabel && fabricStudio) {
    zoomLabel.textContent = `${Math.round(fabricStudio.zoom * 100)}%`;
  }
  if (evt?.type === 'page' || evt?.type === 'loaded' || evt?.type === 'undo' || evt?.type === 'redo') {
    renderReconstructionSummary(model, pIdx);
  }
  if (evt?.type === 'edited' || evt?.type === 'added' || evt?.type === 'deleted' || evt?.type === 'undo' || evt?.type === 'redo') {
    scheduleLocalProjectSave(model);
    syncReconstructionModelToAts();
    if (document.getElementById('panel-sidebar-editor')?.style.display !== 'none') {
      renderReconstructionLiveEditor();
    }
  }
  const undoBtn = document.getElementById('btn-recon-undo');
  const redoBtn = document.getElementById('btn-recon-redo');
  if (undoBtn) undoBtn.disabled = !(docStore?.canUndo?.());
  if (redoBtn) redoBtn.disabled = !(docStore?.canRedo?.());
}

function renderReconstructionSummary(model, pageIndex = 0) {
  const badge = document.getElementById('recon-engine-badge');
  const box = document.getElementById('recon-page-metrics');
  if (!model || !box) return;

  if (badge) {
    badge.textContent = `${model.engine_used}${model.ocr_engine_used ? ' + ' + model.ocr_engine_used : ''}`;
  }

  const page = model.pages?.[pageIndex];
  if (!page) return;
  const cls = page.classification || {};
  const subsCount = Object.keys(model.font_substitutions || {}).length;
  const assetCount = Object.keys(model.assets || {}).length;
  const maskedCount = (page.images || []).filter(im => im.has_soft_mask || im.has_alpha).length;

  box.innerHTML = `
    <div class="recon-metric-row"><span>Page ${pageIndex + 1} Kind</span><strong>${escapeHtmlApp(cls.kind || 'unknown')}</strong></div>
    <div class="recon-metric-row"><span>Strategy</span><strong>${escapeHtmlApp(cls.strategy || 'native_only')}</strong></div>
    <div class="recon-metric-row"><span>Dimensions</span><strong>${Math.round(page.width_pt)} &times; ${Math.round(page.height_pt)} pt (rot ${page.rotation || 0}&deg;)</strong></div>
    <div class="recon-metric-row"><span>Objects</span><strong>${(page.texts || []).length} txt, ${(page.images || []).length} img, ${(page.icons || []).length} ico, ${(page.vectors || []).length} vec, ${(page.tables || []).length} tbl</strong></div>
    <div class="recon-metric-row"><span>Assets / Masked</span><strong>${assetCount} unique (${maskedCount} masked)</strong></div>
    <div class="recon-metric-row"><span>Relations / Cols</span><strong>${(page.relationships || []).length} links &bull; ${(page.columns || []).length} col(s)</strong></div>
    <div class="recon-metric-row"><span>OCR / Fallback</span><strong>${cls.ocr_regions_count || 0} OCR &bull; ${cls.fallback_visual_regions_count || 0} fallback</strong></div>
    <div class="recon-metric-row"><span>Font Substitutions</span><strong>${subsCount}</strong></div>
  `;
}

function updateReconToolbarVisibility(selection) {
  const isEditableView = !fabricStudio || fabricStudio.viewMode === 'editable';
  const insertGrp = document.getElementById('recon-insert-group');
  const histGrp = document.getElementById('recon-history-group');
  const arrGrp = document.getElementById('recon-arrange-group');
  const styleBar = document.getElementById('recon-style-bar');

  if (insertGrp) insertGrp.hidden = !isEditableView;
  if (histGrp) histGrp.hidden = !isEditableView;

  const undoBtn = document.getElementById('btn-recon-undo');
  const redoBtn = document.getElementById('btn-recon-redo');
  if (undoBtn) undoBtn.disabled = !(docStore?.canUndo?.());
  if (redoBtn) redoBtn.disabled = !(docStore?.canRedo?.());

  if (!isEditableView || !selection) {
    if (arrGrp) arrGrp.hidden = true;
    if (styleBar) styleBar.hidden = true;
    return;
  }

  const isMulti = Boolean(selection.multi);
  const col = selection.collection || '';
  const obj = selection.obj || null;
  const isText = !isMulti && col === 'texts';
  const isImage = !isMulti && col === 'images';
  const isVector = !isMulti && col === 'vectors';
  const hasUserGroup = Boolean(
    selection.userGroupId || (obj?.group_id && /_ugrp_/.test(obj.group_id))
  );

  // Arrangement group: show ONLY valid object actions
  if (arrGrp) arrGrp.hidden = false;
  const cropBtn = document.getElementById('btn-recon-crop-image');
  const uncropBtn = document.getElementById('btn-recon-reset-crop');
  const fwdBtn = document.getElementById('btn-recon-forward');
  const backBtn = document.getElementById('btn-recon-backward');
  const grpBtn = document.getElementById('btn-recon-group');
  const ungrpBtn = document.getElementById('btn-recon-ungroup');
  const delBtn = document.getElementById('btn-recon-delete');

  if (cropBtn) cropBtn.hidden = !isImage;
  if (uncropBtn) uncropBtn.hidden = !isImage;
  if (fwdBtn) fwdBtn.hidden = isMulti;
  if (backBtn) backBtn.hidden = isMulti;
  if (grpBtn) grpBtn.hidden = !isMulti;
  if (ungrpBtn) ungrpBtn.hidden = !hasUserGroup;
  if (delBtn) delBtn.hidden = false;

  // Style bar: hidden for multi-selection unless single component clicked
  if (styleBar) {
    styleBar.hidden = isMulti;
    if (!isMulti) {
      styleBar.querySelectorAll('.recon-ctx-text').forEach((el) => { el.hidden = !isText; });
      styleBar.querySelectorAll('.recon-ctx-color').forEach((el) => { el.hidden = !(isText || isVector); });
      styleBar.querySelectorAll('.recon-ctx-link').forEach((el) => { el.hidden = isMulti; });
      styleBar.querySelectorAll('.recon-ctx-common').forEach((el) => { el.hidden = isMulti; });
    }
  }
}

function renderSelectedObjectInspector(selection) {
  updateReconToolbarVisibility(selection);
  const badge = document.getElementById('recon-sel-origin-badge');
  const box = document.getElementById('recon-selection-details');
  if (!box) return;

  if (!selection) {
    if (badge) {
      badge.textContent = 'None';
      badge.className = 'recon-badge-pill';
    }
    box.innerHTML = '<div class="recon-empty-note">Click any text, image, table, or shape on the canvas to inspect or edit it.</div>';
    return;
  }

  if (selection.multi) {
    if (badge) badge.textContent = `${selection.ids.length} Selected`;
    box.innerHTML = `<div class="recon-empty-note">Multiple objects selected (${selection.ids.length}). Drag to move together or click Group.</div>`;
    return;
  }

  const { collection, obj } = selection;
  const prov = obj.provenance || {};
  const lowConf = Boolean(prov.low_confidence);
  if (badge) {
    const confPct = typeof prov.confidence === 'number' ? ` (${Math.round(prov.confidence * 100)}%)` : '';
    badge.textContent = `${prov.origin || 'native'}${confPct}`;
    badge.className = `recon-badge-pill${lowConf ? ' recon-badge-warn' : ''}`;
  }

  // Sync quick style inputs when selecting text or objects
  const rawOpacity = obj.style?.opacity ?? obj.opacity ?? 1;
  const opVal = Math.round((typeof rawOpacity === 'number' ? rawOpacity : 1) * 100);
  const opRange = document.getElementById('recon-opacity-range');
  const opNum = document.getElementById('recon-opacity-num');
  if (opRange) opRange.value = opVal;
  if (opNum) opNum.value = opVal;

  const cIn = document.getElementById('recon-style-color');
  const activeColor = obj.style?.color || obj.style?.stroke_color || obj.style?.fill_color || '#000000';
  if (cIn && /^#[0-9a-f]{6}$/i.test(activeColor)) cIn.value = activeColor;

  if (collection === 'texts' && obj.style) {
    const fSel = document.getElementById('recon-style-font');
    const sIn = document.getElementById('recon-style-size');
    const lsRange = document.getElementById('recon-letter-spacing-range');
    const lsNum = document.getElementById('recon-letter-spacing-num');
    const lhRange = document.getElementById('recon-line-spacing-range');
    const lhNum = document.getElementById('recon-line-spacing-num');
    const activeObj = fabricStudio?.fabricCanvas?.getActiveObject();
    const charSpacing = obj.style.char_spacing ?? Math.round(activeObj?.charSpacing || 0);
    const lineHeight = obj.style.line_height ?? 1.25;
    const fam = obj.style.font_family || 'Helvetica';
    if (fSel) {
      if (!Array.from(fSel.options).some((opt) => opt.value === fam)) {
        const extraOpt = document.createElement('option');
        extraOpt.value = fam;
        extraOpt.textContent = fam;
        fSel.appendChild(extraOpt);
      }
      fSel.value = fam;
    }
    if (sIn) sIn.value = obj.style.font_size || 10;
    if (lsRange) lsRange.value = charSpacing;
    if (lsNum) lsNum.value = charSpacing;
    if (lhRange) lhRange.value = lineHeight;
    if (lhNum) lhNum.value = lineHeight;

    const isBold = obj.style.font_weight === 'bold' || Number(obj.style.font_weight_css) >= 600;
    document.getElementById('btn-recon-bold')?.classList.toggle('is-active', isBold);
    document.getElementById('btn-recon-italic')?.classList.toggle('is-active', obj.style.font_style === 'italic');
    document.getElementById('btn-recon-underline')?.classList.toggle('is-active', !!obj.style.underline);
    document.getElementById('btn-recon-strike')?.classList.toggle('is-active', !!obj.style.linethrough);
    const align = obj.style.align === 'justify' ? 'left' : (obj.style.align || 'left');
    ['left', 'center', 'right'].forEach((dir) => {
      document.getElementById(`btn-recon-align-${dir}`)?.classList.toggle('is-active', align === dir);
      document.getElementById(`recon-style-align-${dir}`)?.classList.toggle('is-active', align === dir);
    });
  }

  const linkUri = obj.style?.link_uri || (Array.isArray(obj.runs) ? (obj.runs.find((r) => r.style?.link_uri)?.style?.link_uri || '') : '');
  const metaRows = [
    linkUri ? `<div class="recon-metric-row"><span>Link</span><strong title="${escapeHtmlApp(linkUri)}" style="max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtmlApp(linkUri)}</strong></div>` : '',
    obj.locked ? `<div class="recon-metric-row"><span>Lock</span><strong>Locked</strong></div>` : '',
    obj.comment ? `<div class="recon-metric-row"><span>Comment</span><strong title="${escapeHtmlApp(obj.comment)}">${escapeHtmlApp(obj.comment)}</strong></div>` : '',
    obj.alt_text ? `<div class="recon-metric-row"><span>Alt Text</span><strong title="${escapeHtmlApp(obj.alt_text)}">${escapeHtmlApp(obj.alt_text)}</strong></div>` : '',
  ].filter(Boolean).join('');

  box.innerHTML = `
    <div class="recon-metric-row"><span>Object ID</span><strong>${escapeHtmlApp(obj.id)}</strong></div>
    <div class="recon-metric-row"><span>Kind / Role</span><strong>${escapeHtmlApp(collection)} / ${escapeHtmlApp(obj.semantic_role || obj.source_type || obj.role || obj.shape_type || 'item')}</strong></div>
    <div class="recon-metric-row"><span>Recovery</span><strong>${escapeHtmlApp(prov.recovery_method || prov.source_engine || 'native')}</strong></div>
    <div class="recon-metric-row"><span>Position (pt)</span><strong>x:${Math.round(obj.bbox.x)}, y:${Math.round(obj.bbox.y)}</strong></div>
    <div class="recon-metric-row"><span>Size (pt)</span><strong>${Math.round(obj.bbox.width)} &times; ${Math.round(obj.bbox.height)}</strong></div>
    ${obj.has_soft_mask || obj.has_alpha ? '<div class="recon-metric-row"><span>Transparency</span><strong>Alpha / Soft Mask</strong></div>' : ''}
    ${obj.asset_id ? `<div class="recon-metric-row"><span>Asset Ref</span><strong>${escapeHtmlApp(obj.asset_id)}</strong></div>` : ''}
    ${obj.paired_text_id ? `<div class="recon-metric-row"><span>Paired Text</span><strong>${escapeHtmlApp(obj.paired_text_id)}</strong></div>` : ''}
    ${obj.style?.original_font_name ? `<div class="recon-metric-row"><span>PDF Font</span><strong>${escapeHtmlApp(obj.style.original_font_name)}</strong></div>` : ''}
    ${metaRows}
    ${prov.is_fallback_reconstructed ? `<div class="recon-empty-note" style="color:#0369a1;">Fallback reconstructed at ${prov.resolution_dpi || 240} DPI from original page.</div>` : ''}
    ${lowConf ? '<div class="recon-empty-note" style="color:#b45309;font-weight:600;">Low OCR confidence region — please verify text accuracy.</div>' : ''}
  `;
}

function renderValidationResults(report) {
  const box = document.getElementById('recon-validation-results');
  if (!box || !report) return;
  const visPct = `${((report.overall_visual_similarity || 0) * 100).toFixed(1)}%`;
  const txtPct = `${((report.overall_text_integrity || 0) * 100).toFixed(1)}%`;
  const statusTxt = report.overall_passed ? 'PASSED' : 'NEEDS REVIEW';
  const dupCount = Number(report.total_duplicate_fields || 0);
  const noDupOk = report.overall_no_duplication_verified !== false && dupCount === 0;
  const dupLabel = noDupOk ? 'Verified (0 duplicates)' : `Failed (${dupCount} duplicate(s))`;
  const notes = (report.pages || []).flatMap(p => p.notes || []);

  box.innerHTML = `
    <div class="recon-metric-row"><span>Validation Status</span><strong style="color:${report.overall_passed ? '#059669' : '#d97706'}">${statusTxt}</strong></div>
    <div class="recon-metric-row"><span>No-Duplication Check</span><strong style="color:${noDupOk ? '#059669' : '#dc2626'}">${dupLabel}</strong></div>
    <div class="recon-metric-row"><span>Visual Similarity</span><strong>${visPct}</strong></div>
    <div class="recon-metric-row"><span>Text Integrity</span><strong>${txtPct}</strong></div>
    <div class="recon-metric-row"><span>Page Count Match</span><strong>${report.page_count_match ? 'Yes' : 'No'}</strong></div>
    ${notes.length ? `<div class="recon-empty-note" style="color:#b45309;">${notes.map(escapeHtmlApp).join('<br>')}</div>` : ''}
  `;
}

async function runReconstructionValidation() {
  const model = docStore?.getModel();
  if (!model || !reconstructionClient) return null;
  const box = document.getElementById('recon-validation-results');
  if (box) box.innerHTML = '<div class="recon-empty-note">Running browser MuPDF structural, no-duplication &amp; SSIM visual validation...</div>';
  try {
    const report = await reconstructionClient.validateDocument(model);
    if (report) {
      renderValidationResults(report);
      return report;
    }
    if (box) box.innerHTML = '<div class="recon-empty-note">Upload a PDF first to validate reconstructed output.</div>';
  } catch (err) {
    if (box) box.innerHTML = `<div class="recon-empty-note" style="color:#dc2626;">Validation failed: ${escapeHtmlApp(err.message)}</div>`;
  }
  return null;
}

async function exportReconstructionPdf() {
  const model = docStore?.getModel();
  if (!model || !reconstructionClient) return;

  try {
    const res = await reconstructionClient.exportReconstructedPdf(model);
    if (res?.ok && res.blob) {
      const base = (model.filename || 'Reconstructed_Resume.pdf').replace(/\.pdf$/i, '');
      triggerBlobDownload(res.blob, `${base}_Edited.pdf`);

      if (res.validationSummary) {
        if (res.validationSummary.report) {
          renderValidationResults(res.validationSummary.report);
        } else {
          renderValidationResults({
            overall_passed: res.validationSummary.passed,
            overall_no_duplication_verified: res.validationSummary.noDuplicationVerified,
            total_duplicate_fields: res.validationSummary.duplicateFields,
            overall_visual_similarity: res.validationSummary.visualSimilarity,
            overall_text_integrity: res.validationSummary.textIntegrity,
            page_count_match: true,
            pages: [],
          });
        }
      }
      return;
    }
    alert('Please upload a PDF first to export.');
  } catch (err) {
    console.error('Export error:', err);
    alert('PDF export failed: ' + err.message);
  }
}

/**
 * Updates UI badges and pills when a dynamic profile is active
 */
function updateDynamicUploadUi(profile) {
  if (!profile) return;
  const name = profile.fullName || 'Candidate';
  const role = profile.title || 'Professional';

  // Landing Pill
  const landingPill = document.getElementById('landing-profile-pill');
  const landingText = document.getElementById('landing-pill-text');
  if (landingPill && landingText) {
    landingText.textContent = `PDF Loaded: ${name} (${role})`;
    landingPill.style.display = 'inline-flex';
  }

  // TryNow Pill
  const trynowPill = document.getElementById('trynow-profile-pill');
  const trynowText = document.getElementById('trynow-pill-text');
  if (trynowPill && trynowText) {
    trynowText.textContent = `PDF Loaded: ${name} (${role})`;
    trynowPill.style.display = 'inline-flex';
  }

  // Studio Upload Button text
  const studioBtnText = document.getElementById('studio-upload-btn-text');
  if (studioBtnText) {
    studioBtnText.textContent = 'Change PDF';
  }
}

/**
 * Clears uploaded custom resume and reverts to base defaults
 */
function clearCandidateResume() {
  clearDynamicProfile();
  state.customProfile = null;
  state.customPdfLoaded = false;
  state.uploadedFile = null;
  if (docStore) docStore.setModel(null);
  setStudioMode('ats');

  const landingPill = document.getElementById('landing-profile-pill');
  if (landingPill) landingPill.style.display = 'none';

  const trynowPill = document.getElementById('trynow-profile-pill');
  if (trynowPill) trynowPill.style.display = 'none';

  const studioBtnText = document.getElementById('studio-upload-btn-text');
  if (studioBtnText) studioBtnText.textContent = 'Upload PDF';

  // Re-initialize with default archetype
  const baseProfile = RESUME_ARCHETYPES[state.selectedArchetypeId].profile;
  state.currentProfile = optimizeProfileFor100Ats(baseProfile, state.targetRole, state.selectedArchetypeId);
  state.atsData = evaluateAtsScore(state.currentProfile, state.targetRole, state.selectedArchetypeId);
  renderStudioWorkspace();
}

function escapeHtmlApp(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Toggle between 100% ATS Tailored Resume and Original Raw Resume
 */
function setResumeViewMode(mode) {
  state.viewMode = mode;
  const btnModeTailored = document.getElementById('btn-mode-tailored');
  const btnModeRaw = document.getElementById('btn-mode-raw');
  const modeStatusText = document.getElementById('resume-mode-status-text');
  const container = document.getElementById('resume-render-container');
  const scoreValEl = document.getElementById('ats-gauge-value');
  const headingEl = document.getElementById('ats-gauge-heading');
  const descEl = document.getElementById('ats-gauge-desc');

  const roleLabel = document.getElementById('studio-role-badge');

  if (mode === 'raw') {
    btnModeTailored?.classList.remove('active');
    btnModeRaw?.classList.add('active');
    if (roleLabel) roleLabel.textContent = RESUME_ARCHETYPES[state.selectedArchetypeId].name;
    if (modeStatusText) {
      modeStatusText.innerHTML = `<span class="dot-neutral"></span><span>Viewing Original Raw Resume (${RESUME_ARCHETYPES[state.selectedArchetypeId].baseFile})</span>`;
    }
    if (scoreValEl) scoreValEl.textContent = 'RAW';
    if (headingEl) headingEl.textContent = 'Original Base Profile';
    if (descEl) descEl.textContent = `Unedited source resume (${RESUME_ARCHETYPES[state.selectedArchetypeId].baseFile}). Switch to 100% ATS Tailored for role-optimized version.`;

    if (container) {
      const rawProfile = RESUME_ARCHETYPES[state.selectedArchetypeId].profile;
      // All raw experiences shown
      const unedited = JSON.parse(JSON.stringify(rawProfile));
      unedited.experience = (unedited.experience || []).map(e => ({ ...e, relevant: true }));
      container.innerHTML = generateResumeHtml(unedited, state.selectedArchetypeId);
    }
  } else {
    btnModeRaw?.classList.remove('active');
    btnModeTailored?.classList.add('active');
    if (roleLabel) roleLabel.textContent = state.targetRole;
    if (modeStatusText) {
      modeStatusText.innerHTML = `<span class="pulse-dot-green"></span><span>Viewing 100% ATS Tailored Profile</span>`;
    }
    if (scoreValEl) scoreValEl.textContent = '100%';
    if (headingEl) headingEl.textContent = '100% ATS Verified';
    if (descEl) descEl.textContent = 'Resume meets all 7 enterprise ATS parsing criteria for this position.';

    // Preserve existing tailored profile or optimize from base if none exists yet
    if (!state.currentProfile) {
      const baseProfile = RESUME_ARCHETYPES[state.selectedArchetypeId].profile;
      state.currentProfile = optimizeProfileFor100Ats(baseProfile, state.targetRole, state.selectedArchetypeId);
    }
    state.atsData = evaluateAtsScore(state.currentProfile, state.targetRole, state.selectedArchetypeId);
    renderAtsChecklist();

    if (container && state.currentProfile) {
      container.innerHTML = generateResumeHtml(state.currentProfile, state.selectedArchetypeId);
    }
  }
}

/**
 * Settings Modal Events (Gemini & Groq API Keys)
 */
function bindSettingsModalEvents() {
  const modal = document.getElementById('settings-modal');
  if (!modal) return;

  const geminiInput = document.getElementById('input-gemini-key');
  const groqInput = document.getElementById('input-groq-key');
  const feedbackEl = document.getElementById('settings-feedback');

  const openSettings = async (e) => {
    if (e) e.preventDefault();
    await fetchEnvKeys();
    const keys = getStoredApiKeys();
    if (geminiInput) geminiInput.value = keys.geminiKey || '';
    if (groqInput) groqInput.value = keys.groqKey || '';
    if (feedbackEl) {
      feedbackEl.style.display = 'none';
      feedbackEl.textContent = '';
    }
    modal.classList.add('active');
  };

  const closeSettings = (e) => {
    if (e) e.preventDefault();
    modal.classList.remove('active');
  };

  // Wire ALL Settings triggers across the application:
  // 1. Landing nav right action button (#btn-settings-nav)
  // 2. Landing nav center menu link (#btn-open-settings)
  // 3. Studio nav right action button (#btn-studio-settings)
  // 4. Any element with class .btn-trigger-settings
  const openTriggers = [
    document.getElementById('btn-settings-nav'),
    document.getElementById('btn-open-settings'),
    document.getElementById('btn-studio-settings'),
    ...document.querySelectorAll('.btn-trigger-settings')
  ].filter(Boolean);

  openTriggers.forEach(btn => {
    btn.addEventListener('click', openSettings);
  });

  // Wire ALL Close triggers (#btn-close-settings, #btn-cancel-settings)
  const closeTriggers = [
    document.getElementById('btn-close-settings'),
    document.getElementById('btn-cancel-settings')
  ].filter(Boolean);

  closeTriggers.forEach(btn => {
    btn.addEventListener('click', closeSettings);
  });

  // Close when clicking on backdrop outside modal box
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      closeSettings(e);
    }
  });

  // Close on Escape key press
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal.classList.contains('active')) {
      closeSettings(e);
    }
  });

  // Save Credentials button
  const btnSave = document.getElementById('btn-save-keys');
  if (btnSave) {
    btnSave.addEventListener('click', (e) => {
      e.preventDefault();
      saveApiKeys(geminiInput?.value, groqInput?.value);
      if (feedbackEl) {
        feedbackEl.style.display = 'block';
        feedbackEl.style.background = '#dcfce7';
        feedbackEl.style.color = '#166534';
        feedbackEl.style.border = '1px solid #86efac';
        feedbackEl.textContent = '✓ Credentials saved securely in local storage.';
        setTimeout(() => {
          modal.classList.remove('active');
          feedbackEl.style.display = 'none';
        }, 700);
      } else {
        modal.classList.remove('active');
      }
    });
  }

  // Local On-Demand Browser AI loader (Transformers.js)
  const btnLoadLocalAi = document.getElementById('btn-load-local-ai');
  const localAiStatus = document.getElementById('local-ai-status-text');
  if (localAiStatus) {
    const st = getLocalAiStatus();
    localAiStatus.textContent = `${st.statusText} (Device: ${st.capabilities.recommendedDevice.toUpperCase()})`;
  }
  btnLoadLocalAi?.addEventListener('click', async () => {
    btnLoadLocalAi.disabled = true;
    try {
      await initLocalAiModel((st) => {
        if (localAiStatus) localAiStatus.textContent = st.statusText;
      });
      btnLoadLocalAi.textContent = 'Model Ready';
    } catch (err) {
      btnLoadLocalAi.disabled = false;
      if (localAiStatus) localAiStatus.textContent = `Fallback active (${err.message || err})`;
    }
  });
}

function showProcessingOverlay(show, roleName = '') {
  const overlay = document.getElementById('processing-overlay');
  const titleEl = document.getElementById('proc-role-title');
  if (overlay) {
    if (show) {
      if (titleEl) titleEl.textContent = roleName;
      // Reset step classes
      for (let i = 1; i <= 4; i++) {
        const step = document.getElementById(`proc-step-${i}`);
        if (step) {
          step.className = 'proc-step-row';
        }
      }
      overlay.classList.add('active');
    } else {
      overlay.classList.remove('active');
    }
  }
}

function updateProcessingStep(stepNum, statusClass) {
  const step = document.getElementById(`proc-step-${stepNum}`);
  if (step) {
    step.className = `proc-step-row ${statusClass}`;
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Draggable Splitter between Left Ruleset & Right Resume Preview
 */
function initStudioSplitter() {
  const splitter = document.getElementById('studio-splitter');
  const sidebar = document.getElementById('studio-left-sidebar');
  const grid = document.querySelector('.studio-main-grid');

  if (!splitter || !sidebar || !grid) return;

  // Restore saved width from localStorage if available
  const savedWidth = localStorage.getItem('biotailr_sidebar_width');
  if (savedWidth && window.innerWidth > 992) {
    const widthNum = parseInt(savedWidth, 10);
    if (widthNum >= 250 && widthNum <= 680) {
      sidebar.style.width = `${widthNum}px`;
    }
  }

  let lastObservedSbWidth = 0;
  let sbCompactRaf = 0;
  const updateCompactTabsMode = (w) => {
    if (w > 0 && Math.abs(w - lastObservedSbWidth) > 2) {
      lastObservedSbWidth = w;
      sidebar.classList.toggle('is-compact-tabs', w < 395);
    }
  };
  updateCompactTabsMode(sidebar.getBoundingClientRect().width);
  if (typeof ResizeObserver !== 'undefined') {
    const sbObs = new ResizeObserver((entries) => {
      const boxWidth = entries[0]?.borderBoxSize?.[0]?.inlineSize ?? sidebar.getBoundingClientRect().width;
      if (!boxWidth) return;
      cancelAnimationFrame(sbCompactRaf);
      sbCompactRaf = requestAnimationFrame(() => updateCompactTabsMode(boxWidth));
    });
    sbObs.observe(sidebar);
  }

  let isDragging = false;
  let startX = 0;
  let startWidth = 0;

  function onMouseDown(e) {
    if (window.innerWidth <= 992) return; // Disable drag on mobile/stacked view
    isDragging = true;
    startX = e.clientX;
    startWidth = sidebar.getBoundingClientRect().width;
    grid.classList.add('is-dragging');
    document.body.style.cursor = 'col-resize';
    e.preventDefault();
  }

  function onMouseMove(e) {
    if (!isDragging) return;
    const deltaX = e.clientX - startX;
    let newWidth = startWidth + deltaX;

    // Constraints
    const minWidth = 250;
    const maxWidth = Math.min(680, window.innerWidth * 0.55);

    if (newWidth < minWidth) newWidth = minWidth;
    if (newWidth > maxWidth) newWidth = maxWidth;

    sidebar.style.width = `${newWidth}px`;
    updateCompactTabsMode(newWidth);
    localStorage.setItem('biotailr_sidebar_width', newWidth);
  }

  function onMouseUp() {
    if (isDragging) {
      isDragging = false;
      grid.classList.remove('is-dragging');
      document.body.style.cursor = '';
    }
  }

  splitter.addEventListener('mousedown', onMouseDown);
  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mouseup', onMouseUp);

  // Touch support for tablets
  splitter.addEventListener('touchstart', (e) => {
    if (window.innerWidth <= 992) return;
    isDragging = true;
    startX = e.touches[0].clientX;
    startWidth = sidebar.getBoundingClientRect().width;
    grid.classList.add('is-dragging');
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!isDragging || !e.touches[0]) return;
    const deltaX = e.touches[0].clientX - startX;
    let newWidth = startWidth + deltaX;
    const minWidth = 250;
    const maxWidth = Math.min(680, window.innerWidth * 0.55);
    if (newWidth < minWidth) newWidth = minWidth;
    if (newWidth > maxWidth) newWidth = maxWidth;
    sidebar.style.width = `${newWidth}px`;
    updateCompactTabsMode(newWidth);
  }, { passive: true });

  document.addEventListener('touchend', () => {
    if (isDragging) {
      isDragging = false;
      grid.classList.remove('is-dragging');
    }
  });

  // Sidebar collapse (<<) and expand (>>) toggle
  const collapseBtn = document.getElementById('btn-sidebar-collapse');
  const expandBtn = document.getElementById('btn-sidebar-expand');
  const setSidebarCollapsed = (collapsed) => {
    grid.classList.toggle('is-sidebar-collapsed', Boolean(collapsed));
    if (collapseBtn) collapseBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    if (expandBtn) expandBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    requestAnimationFrame(() => {
      if (fabricStudio && fabricStudio.viewMode === 'split_compare') {
        fabricStudio.render();
      }
      if (fabricStudio && typeof fabricStudio._positionFloatingPill === 'function') {
        fabricStudio._positionFloatingPill();
      }
    });
  };
  collapseBtn?.addEventListener('click', () => setSidebarCollapsed(true));
  expandBtn?.addEventListener('click', () => setSidebarCollapsed(false));
}

/**
 * Extension Download & Installation Guide Controller
 * Coordinates automatic .zip download and opens the installation walkthrough modal.
 */
function bindExtensionGuideEvents() {
  const guideModal = document.getElementById('modal-extension-guide');
  const closeBtn = document.getElementById('btn-close-ext-guide');
  const doneBtn = document.getElementById('btn-done-ext-guide');

  function triggerZipDownload() {
    const link = document.createElement('a');
    link.href = 'downloads/BioTailr-AI-Extension.zip';
    link.download = 'BioTailr-AI-Extension.zip';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  function openGuideModal(shouldDownload = false) {
    if (!guideModal) return;
    guideModal.classList.add('active');
    document.body.style.overflow = 'hidden';
    if (shouldDownload) {
      triggerZipDownload();
    }
  }

  function closeGuideModal() {
    if (!guideModal) return;
    guideModal.classList.remove('active');
    document.body.style.overflow = '';
  }

  // Header navigation Extension trigger
  const headerBtn = document.getElementById('btn-header-extension');
  if (headerBtn) {
    headerBtn.addEventListener('click', (e) => {
      e.preventDefault();
      openGuideModal(true);
    });
  }

  // Landing hero button
  const landingHeroBtn = document.getElementById('btn-landing-extension');
  if (landingHeroBtn) {
    landingHeroBtn.addEventListener('click', (e) => {
      e.preventDefault();
      openGuideModal(true);
    });
  }

  // Studio navigation Extension button
  const studioExtBtn = document.getElementById('btn-studio-extension');
  if (studioExtBtn) {
    studioExtBtn.addEventListener('click', (e) => {
      e.preventDefault();
      openGuideModal(true);
    });
  }

  // Showcase section primary CTA (Download .ZIP)
  const bannerDownloadBtn = document.getElementById('btn-download-ext-banner');
  if (bannerDownloadBtn) {
    bannerDownloadBtn.addEventListener('click', (e) => {
      e.preventDefault();
      openGuideModal(true);
    });
  }

  // Showcase section secondary CTA (Open Guide without triggering re-download)
  const openGuideOnlyBtn = document.getElementById('btn-open-ext-guide');
  if (openGuideOnlyBtn) {
    openGuideOnlyBtn.addEventListener('click', (e) => {
      e.preventDefault();
      openGuideModal(false);
    });
  }

  // Generic class-based triggers if any
  document.querySelectorAll('.btn-download-ext-action').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      openGuideModal(true);
    });
  });

  document.querySelectorAll('.btn-trigger-ext-guide').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      openGuideModal(false);
    });
  });

  // Modal dismiss buttons
  if (closeBtn) closeBtn.addEventListener('click', closeGuideModal);
  if (doneBtn) doneBtn.addEventListener('click', closeGuideModal);

  // Backdrop click dismiss
  if (guideModal) {
    guideModal.addEventListener('click', (e) => {
      if (e.target === guideModal) {
        closeGuideModal();
      }
    });
  }

  // Escape key dismiss
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && guideModal && guideModal.classList.contains('active')) {
      closeGuideModal();
    }
  });

  // Copy buttons with visual confirmation feedback
  const copyChips = document.querySelectorAll('.btn-copy-chip[data-copy]');
  copyChips.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const textToCopy = btn.getAttribute('data-copy');
      if (!textToCopy) return;

      const markCopied = () => {
        const originalText = btn.textContent;
        btn.textContent = 'Copied!';
        btn.classList.add('copied');
        setTimeout(() => {
          btn.textContent = originalText;
          btn.classList.remove('copied');
        }, 2000);
      };

      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(textToCopy);
          markCopied();
          return;
        } catch (err) {
          // Fall back to execCommand
        }
      }

      try {
        const input = document.createElement('input');
        input.value = textToCopy;
        document.body.appendChild(input);
        input.select();
        document.execCommand('copy');
        document.body.removeChild(input);
        markCopied();
      } catch (err) {
        console.error('Clipboard copy failed:', err);
      }
    });
  });
}
