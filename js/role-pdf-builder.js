/**
 * BioTailr AI — Role-Tailored Resume Vector PDF Builder (100% Browser-Only).
 *
 * Compiles any tailored candidate profile + archetype into a crisp, 1-page A4
 * vector PDF (`Uint8Array`) with embedded clickable URI `/Link` annotations,
 * bold inline runs, hairline section rules, right-aligned date/location rows,
 * and automatic 1-page vertical auto-fit.
 *
 * Feeding this generated PDF through `reconstructionClient.reconstructFromBytes`
 * ensures Role-Generated resumes share 100% feature parity with Uploaded PDFs:
 * Find & Replace (draggable + highlighted), Edit Content, +Text/+Box/+Line/+Image,
 * Undo/Redo, Split Compare, Original PDF view, Formatting toolbar, and PDF export.
 */

import { PDFDocument, StandardFonts, PDFName, PDFString, rgb } from 'pdf-lib';

const PAGE_W = 595; // A4 width in pt
const PAGE_H = 842; // A4 height in pt
const MARGIN_X = 34;
const CONTENT_W = PAGE_W - MARGIN_X * 2;
const TOP_Y = PAGE_H - 28;
const BOTTOM_Y = 24;

function winAnsiSafe(str) {
  if (!str) return '';
  return String(str)
    .replace(/\u2013|\u2014/g, '-')
    .replace(/\u2018|\u2019/g, "'")
    .replace(/\u201C|\u201D/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    // Strip characters outside printable WinAnsi range while keeping bullet & basic Latin-1
    .replace(/[^\x20-\x7E\xA0-\xFF\u2022]/g, ' ')
    .replace(/\s+/g, ' ');
}

function normalizeUrl(raw) {
  const s = (raw || '').trim();
  if (!s) return null;
  if (/^(https?:|mailto:|tel:)/i.test(s)) return s;
  if (s.includes('@') && !s.includes('/')) return `mailto:${s}`;
  return `https://${s.replace(/^\/+/, '')}`;
}

function addLinkAnnotation(pdfDoc, page, rect, uri) {
  if (!uri || !rect) return;
  const [x1, y1, x2, y2] = rect;
  if (x2 <= x1 || y2 <= y1) return;
  const annot = pdfDoc.context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [x1, y1, x2, y2],
    Border: [0, 0, 0],
    A: {
      Type: 'Action',
      S: 'URI',
      URI: PDFString.of(uri),
    },
  });
  const ref = pdfDoc.context.register(annot);
  const annotsKey = PDFName.of('Annots');
  const existing = page.node.lookup(annotsKey);
  if (existing && typeof existing.push === 'function') {
    existing.push(ref);
  } else {
    page.node.set(annotsKey, pdfDoc.context.obj([ref]));
  }
}

/**
 * Word-wrap an array of styled spans `[{ text, font, size, color, underline, uri }]`
 * into lines fitting within `maxWidth`.
 */
function wrapStyledRuns(runs, maxWidth) {
  const tokens = [];
  for (const r of runs) {
    const clean = winAnsiSafe(r.text || '');
    const trailingSpace = /\s$/.test(clean);
    const trimmed = clean.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(' ');
    parts.forEach((word, idx) => {
      if (!word && idx > 0) return;
      tokens.push({
        text: word,
        font: r.font,
        size: r.size,
        color: r.color || rgb(0.06, 0.09, 0.14),
        underline: Boolean(r.underline),
        uri: r.uri || null,
        spaceAfter: idx < parts.length - 1 || trailingSpace,
      });
    });
  }

  const lines = [];
  let curLine = [];
  let curW = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const wordStr = tok.text + (tok.spaceAfter ? ' ' : '');
    const wordW = tok.font.widthOfTextAtSize(tok.text, tok.size);
    const fullW = tok.font.widthOfTextAtSize(wordStr, tok.size);

    if (curLine.length > 0 && curW + wordW > maxWidth) {
      lines.push(curLine);
      curLine = [];
      curW = 0;
    }
    curLine.push({ ...tok, drawText: wordStr, width: fullW, textWidth: wordW });
    curW += fullW;
  }
  if (curLine.length > 0) lines.push(curLine);
  return lines;
}

/**
 * Renders the profile at `scale` either as a dry measurement run (`draw = false`)
 * or onto `page` (`draw = true`). Returns final cursor Y (bottom-up coordinates).
 */
function layoutResume(pdfDoc, page, fonts, profile, archetypeId, scale, draw) {
  const { regular, bold, italic } = fonts;
  const p = profile || {};
  const ink = rgb(0.06, 0.08, 0.13);
  const muted = rgb(0.24, 0.29, 0.36);
  const ruleColor = rgb(0.18, 0.22, 0.28);

  const fsName = 16.5 * scale;
  const fsSub = 9.5 * scale;
  const fsSec = 9.8 * scale;
  const fsBody = 8.9 * scale;
  const fsSmall = 8.3 * scale;
  const lineStep = fsBody * 1.28;
  const secGap = 8.5 * scale;

  let y = TOP_Y;

  const drawTextRun = (str, x, baselineY, font, size, color = ink, opts = {}) => {
    const clean = winAnsiSafe(str);
    if (!clean) return 0;
    const w = font.widthOfTextAtSize(clean, size);
    if (draw) {
      page.drawText(clean, { x, y: baselineY, font, size, color });
      if (opts.underline) {
        page.drawLine({
          start: { x, y: baselineY - 1.4 },
          end: { x: x + w, y: baselineY - 1.4 },
          thickness: 0.55,
          color,
        });
      }
      if (opts.uri) {
        addLinkAnnotation(pdfDoc, page, [x, baselineY - 2, x + w, baselineY + size * 0.95], opts.uri);
      }
    }
    return w;
  };

  const drawSectionHeader = (title) => {
    y -= secGap;
    drawTextRun(title.toUpperCase(), MARGIN_X, y, bold, fsSec, ink);
    y -= 3.5 * scale;
    if (draw) {
      page.drawLine({
        start: { x: MARGIN_X, y },
        end: { x: PAGE_W - MARGIN_X, y },
        thickness: 0.75,
        color: ruleColor,
      });
    }
    y -= lineStep * 0.92;
  };

  const drawWrapped = (runs, startX, maxW, customStep = lineStep) => {
    const lines = wrapStyledRuns(runs, maxW);
    for (const line of lines) {
      let x = startX;
      // Group contiguous tokens sharing uri + underline for cleaner link rects
      let linkStartX = null;
      let linkUri = null;
      let linkEndX = x;
      const flushLink = () => {
        if (draw && linkUri && linkEndX > linkStartX) {
          addLinkAnnotation(pdfDoc, page, [linkStartX, y - 2, linkEndX, y + fsBody * 0.95], linkUri);
        }
        linkStartX = null;
        linkUri = null;
      };

      for (let ti = 0; ti < line.length; ti++) {
        const tok = line[ti];
        const isLast = ti === line.length - 1;
        const txt = isLast ? tok.text : tok.drawText;
        const tw = tok.font.widthOfTextAtSize(txt, tok.size);
        if (draw) {
          page.drawText(txt, { x, y, font: tok.font, size: tok.size, color: tok.color });
          if (tok.underline) {
            const uw = tok.font.widthOfTextAtSize(tok.text, tok.size);
            page.drawLine({
              start: { x, y: y - 1.4 },
              end: { x: x + uw, y: y - 1.4 },
              thickness: 0.55,
              color: tok.color,
            });
          }
        }
        if (tok.uri) {
          if (linkUri === tok.uri) {
            linkEndX = x + tok.textWidth;
          } else {
            flushLink();
            linkStartX = x;
            linkUri = tok.uri;
            linkEndX = x + tok.textWidth;
          }
        } else {
          flushLink();
        }
        x += tw;
      }
      flushLink();
      y -= customStep;
    }
    return lines.length;
  };

  const drawBullet = (runs) => {
    const bulletX = MARGIN_X + 6;
    const textX = MARGIN_X + 16;
    if (draw) {
      page.drawText('\u2022', { x: bulletX, y, font: bold, size: fsBody, color: ink });
    }
    drawWrapped(runs, textX, CONTENT_W - 16, lineStep);
  };

  // ─── HEADER ───────────────────────────────────────────────────────────────
  const fullName = p.fullName || 'SANJAY N';
  const titleStr = p.title || 'AI Engineer | Software Engineer';
  const email = p.email || '2005sanjaynrs@gmail.com';
  const phone = p.phone || '+91 93615 99018';
  const location = p.location || 'Coimbatore, Tamil Nadu';
  const github = p.github || 'https://github.com/RNS-Forge';
  const linkedin = p.linkedin || 'www.linkedin.com/in/sanjay--n';
  const portfolioUri = normalizeUrl(p.portfolio || 'https://rns-forge.github.io/RNS_Professional_Profile/');

  if (archetypeId === 'manufacturing' || archetypeId === 'communication') {
    const nameW = bold.widthOfTextAtSize(winAnsiSafe(fullName), fsName);
    drawTextRun(fullName, (PAGE_W - nameW) / 2, y, bold, fsName, ink, { uri: portfolioUri });
    y -= 13.5 * scale;
    const roleW = regular.widthOfTextAtSize(winAnsiSafe(titleStr), fsSub);
    drawTextRun(titleStr, (PAGE_W - roleW) / 2, y, regular, fsSub, muted);
    y -= 12 * scale;
    const contactParts = [
      { label: email, uri: `mailto:${email}`, underline: true },
      { label: ' | ', uri: null, underline: false },
      { label: phone, uri: `tel:${phone.replace(/\s+/g, '')}`, underline: false },
      { label: ' | ', uri: null, underline: false },
      { label: location, uri: null, underline: false },
      { label: ' | ', uri: null, underline: false },
      { label: linkedin, uri: normalizeUrl(linkedin), underline: true },
    ];
    const totalContactW = contactParts.reduce((acc, c) => acc + regular.widthOfTextAtSize(winAnsiSafe(c.label), fsSmall), 0);
    let cx = Math.max(MARGIN_X, (PAGE_W - totalContactW) / 2);
    for (const part of contactParts) {
      cx += drawTextRun(part.label, cx, y, regular, fsSmall, ink, {
        uri: part.uri,
        underline: part.underline,
      });
    }
    y -= 5 * scale;
  } else {
    // Executive 2-column Developer header matching Resume.html layout
    const headerTopY = y;
    drawTextRun(fullName, MARGIN_X, headerTopY - 2, bold, fsName, ink, { uri: portfolioUri });
    y = headerTopY - 17 * scale;
    const subLines = drawWrapped(
      [{ text: titleStr, font: regular, size: Math.min(9.0 * scale, fsSub), color: muted }],
      MARGIN_X,
      178,
      10.5 * scale
    );
    const leftBottomY = headerTopY - 17 * scale - Math.max(0, subLines - 1) * 10.5 * scale;

    const fsContact = Math.min(7.9, fsSmall);
    const col1X = MARGIN_X + 190;
    const col2X = MARGIN_X + 318;
    const row1Y = headerTopY;
    const row2Y = headerTopY - 11.5 * scale;
    const row3Y = headerTopY - 23 * scale;

    const drawKv = (x, ky, label, val, opts = {}) => {
      const lw = drawTextRun(label, x, ky, bold, fsContact, ink);
      drawTextRun(val, x + lw, ky, regular, fsContact, ink, opts);
    };

    const shortCity = location.toLowerCase().includes('coimbatore') ? 'Coimbatore , TN' : location;
    drawKv(col1X, row1Y, 'City : ', shortCity);
    drawKv(col2X, row1Y, 'Email : ', email, { uri: `mailto:${email}`, underline: true });
    drawKv(col1X, row2Y, 'Phone : ', phone, { uri: `tel:${phone.replace(/\s+/g, '')}` });
    drawKv(col2X, row2Y, 'Github : ', github.replace(/^https?:\/\//i, ''), {
      uri: normalizeUrl(github),
      underline: true,
    });
    drawKv(col1X, row3Y, 'LinkedIn : ', linkedin, {
      uri: normalizeUrl(linkedin),
      underline: true,
    });

    y = Math.min(row3Y, leftBottomY) - 6 * scale;
  }

  // ─── PROFESSIONAL SUMMARY ────────────────────────────────────────────────
  if (p.summary) {
    drawSectionHeader('PROFESSIONAL SUMMARY');
    drawWrapped([{ text: p.summary, font: regular, size: fsBody, color: ink }], MARGIN_X, CONTENT_W);
  }

  // ─── TECHNICAL SKILLS / TOOLS ────────────────────────────────────────────
  if (p.skillCategories && Object.keys(p.skillCategories).length > 0) {
    drawSectionHeader('TECHNICAL SKILLS');
    for (const [cat, listVal] of Object.entries(p.skillCategories)) {
      const listStr = Array.isArray(listVal) ? listVal.join(', ') : String(listVal || '');
      drawBullet([
        { text: `${cat} : `, font: bold, size: fsBody, color: ink },
        { text: listStr, font: regular, size: fsBody, color: ink },
      ]);
    }
  } else if (Array.isArray(p.skills) && p.skills.length > 0) {
    drawSectionHeader('TECHNICAL SKILLS');
    drawWrapped([{ text: p.skills.join(', '), font: regular, size: fsBody, color: ink }], MARGIN_X, CONTENT_W);
  }

  // ─── PROFESSIONAL EXPERIENCE ─────────────────────────────────────────────
  const visibleExp = (p.experience || []).filter((e) => e.relevant !== false);
  if (visibleExp.length > 0) {
    drawSectionHeader('PROFESSIONAL EXPERIENCE');
    for (const exp of visibleExp) {
      const comp = winAnsiSafe(exp.company || '');
      const role = winAnsiSafe(exp.role || '');
      const period = winAnsiSafe(exp.period || '');
      const compUri = normalizeUrl(exp.companyUrl);

      let lx = MARGIN_X;
      lx += drawTextRun(comp, lx, y, bold, fsBody, ink, { uri: compUri });
      if (role) {
        drawTextRun(` - ${role}`, lx, y, regular, fsBody, ink);
      }
      if (period) {
        const pw = bold.widthOfTextAtSize(period, fsBody);
        drawTextRun(period, PAGE_W - MARGIN_X - pw, y, bold, fsBody, ink);
      }
      y -= lineStep * 0.96;

      if (exp.project || exp.location) {
        if (exp.project) {
          const px = drawTextRun('Project: ', MARGIN_X, y, regular, fsSmall, ink);
          drawTextRun(exp.project, MARGIN_X + px, y, italic, fsSmall, muted);
        }
        if (exp.location) {
          const locClean = winAnsiSafe(exp.location);
          const locW = italic.widthOfTextAtSize(locClean, fsSmall);
          drawTextRun(locClean, PAGE_W - MARGIN_X - locW, y, italic, fsSmall, muted);
        }
        y -= lineStep * 0.96;
      }

      if (exp.companyNote) {
        drawWrapped([{ text: exp.companyNote, font: italic, size: fsSmall, color: muted }], MARGIN_X, CONTENT_W, lineStep * 0.94);
      }

      for (const h of exp.highlights || []) {
        drawBullet([{ text: h, font: regular, size: fsBody, color: ink }]);
      }
      y -= 2.5 * scale;
    }
  }

  // ─── PROJECTS ────────────────────────────────────────────────────────────
  if (Array.isArray(p.projects) && p.projects.length > 0) {
    drawSectionHeader('PROJECTS');
    for (const proj of p.projects) {
      drawBullet([
        { text: `${proj.name || 'Project'} - `, font: bold, size: fsBody, color: ink, uri: normalizeUrl(proj.url) },
        { text: proj.description || '', font: regular, size: fsBody, color: ink },
      ]);
    }
  }

  // ─── EDUCATION ───────────────────────────────────────────────────────────
  if (Array.isArray(p.education) && p.education.length > 0) {
    drawSectionHeader('EDUCATION');
    for (const edu of p.education) {
      const deg = winAnsiSafe(edu.degree || '');
      const yr = winAnsiSafe(edu.year || '');
      drawTextRun(deg, MARGIN_X, y, bold, fsBody, ink);
      if (yr) {
        const yw = bold.widthOfTextAtSize(yr, fsBody);
        drawTextRun(yr, PAGE_W - MARGIN_X - yw, y, bold, fsBody, ink);
      }
      y -= lineStep * 0.96;

      const inst = winAnsiSafe(edu.institution || '');
      const loc = winAnsiSafe(edu.location || 'Coimbatore, Tamil Nadu');
      if (inst) drawTextRun(inst, MARGIN_X, y, regular, fsBody, ink);
      if (loc) {
        const lw = italic.widthOfTextAtSize(loc, fsSmall);
        drawTextRun(loc, PAGE_W - MARGIN_X - lw, y, italic, fsSmall, muted);
      }
      y -= lineStep * 0.96;

      if (edu.details) {
        drawBullet([{ text: edu.details, font: regular, size: fsBody, color: ink }]);
      }
    }
  }

  // ─── AWARDS AND CERTIFICATION ────────────────────────────────────────────
  if (Array.isArray(p.certifications) && p.certifications.length > 0) {
    drawSectionHeader('AWARDS AND CERTIFICATION');
    for (const cert of p.certifications) {
      drawBullet([{ text: cert, font: regular, size: fsBody, color: ink }]);
    }
  }

  // ─── LANGUAGES ───────────────────────────────────────────────────────────
  if (p.languages) {
    drawSectionHeader('LANGUAGES');
    drawWrapped([{ text: p.languages, font: regular, size: fsBody, color: ink }], MARGIN_X, CONTENT_W);
  }

  return y;
}

/**
 * Compile a structured Role Resume profile into a 1-page A4 vector PDF.
 * @param {object} profile
 * @param {string} archetypeId
 * @returns {Promise<Uint8Array>}
 */
export async function buildRoleResumePdfBytes(profile, archetypeId = 'developer') {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(`${winAnsiSafe(profile?.fullName || 'Candidate')} - ${winAnsiSafe(profile?.title || 'Resume')}`);
  pdfDoc.setCreator('BioTailr AI Browser Engine');

  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const italic = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);
  const fonts = { regular, bold, italic };

  const page = pdfDoc.addPage([PAGE_W, PAGE_H]);

  // Multi-pass auto-fit so content cleanly fits on a single A4 page
  let chosenScale = 1.0;
  for (const tryScale of [1.0, 0.95, 0.91, 0.87, 0.83, 0.78]) {
    const endY = layoutResume(pdfDoc, page, fonts, profile, archetypeId, tryScale, false);
    chosenScale = tryScale;
    if (endY >= BOTTOM_Y) break;
  }

  layoutResume(pdfDoc, page, fonts, profile, archetypeId, chosenScale, true);
  return await pdfDoc.save();
}
