// M7: Real downloadable PDF report generator via dynamic pdf-lib import (protects Worker cold-start CPU budget).
// Uses StandardFonts.Helvetica & HelveticaBold on US Letter (612 x 792) with restrained Apple-like layout.
import type { Breakdown, ReportResponse } from '../../shared/types';

/** Replaces characters outside WinAnsi Latin-1 so StandardFonts.Helvetica never throws on Unicode punctuation. */
function cleanPdfText(input: string): string {
  return String(input || '')
    .replace(/[\u2013\u2014]/g, ', ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u00B7/g, ' | ')
    .replace(/\u2192/g, ' to ')
    .replace(/\u2194/g, ' and ')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function renderReportPdf(report: ReportResponse): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');

  const doc = await PDFDocument.create();
  doc.setTitle(`${cleanPdfText(report.org)} Program Report (${cleanPdfText(report.label)})`);
  doc.setCreator('AttendClear');
  doc.setProducer('AttendClear');

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN = 48;
  const CONTENT_W = PAGE_W - MARGIN * 2;

  const ink = rgb(0.067, 0.067, 0.067);
  const inkMuted = rgb(0.38, 0.41, 0.47);
  const accent = rgb(0.302, 0.42, 0.996); // #4D6BFE
  const line = rgb(0.88, 0.89, 0.92);
  const wash = rgb(0.965, 0.969, 0.984);

  let page = doc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - MARGIN;

  const ensureSpace = (needed: number) => {
    if (y - needed < MARGIN + 24) {
      page = doc.addPage([PAGE_W, PAGE_H]);
      y = PAGE_H - MARGIN;
    }
  };

  // Top accent bar
  page.drawRectangle({ x: MARGIN, y: PAGE_H - 28, width: 42, height: 4, color: accent });

  // Header
  page.drawText(cleanPdfText(`${report.org.toUpperCase()}  |  PROGRAM OUTCOMES`), {
    x: MARGIN,
    y: y - 4,
    size: 9,
    font: bold,
    color: inkMuted,
  });
  y -= 28;
  const heading = report.quarter === 'custom' ? 'Custom date range' : report.label;
  page.drawText(cleanPdfText(heading), { x: MARGIN, y, size: 22, font: bold, color: ink });
  y -= 18;
  page.drawText(cleanPdfText(`${report.period.start} to ${report.period.end}`), {
    x: MARGIN,
    y,
    size: 11,
    font,
    color: inkMuted,
  });
  y -= 16;
  page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.75, color: line });
  y -= 20;

  // 4 KPI Cards (2 x 2 grid)
  const cardGap = 12;
  const cardW = (CONTENT_W - cardGap) / 2;
  const cardH = 66;
  for (let i = 0; i < Math.min(4, report.kpis.length); i++) {
    const kpi = report.kpis[i];
    const col = i % 2;
    const row = Math.floor(i / 2);
    const x = MARGIN + col * (cardW + cardGap);
    const top = y - row * (cardH + cardGap);
    page.drawRectangle({ x, y: top - cardH, width: cardW, height: cardH, color: wash, borderColor: line, borderWidth: 0.75 });
    page.drawText(cleanPdfText(kpi.label.toUpperCase()), { x: x + 14, y: top - 18, size: 8, font: bold, color: inkMuted });
    page.drawText(cleanPdfText(kpi.value), { x: x + 14, y: top - 42, size: 20, font: bold, color: ink });
    page.drawText(cleanPdfText(kpi.sub), { x: x + 14, y: top - 56, size: 9, font, color: inkMuted });
  }
  y -= (cardH * 2 + cardGap + 24);

  const drawBreakdown = (title: string, rows: Breakdown[], showRate: boolean) => {
    if (!rows.length) return;
    ensureSpace(44 + rows.length * 20);
    page.drawText(cleanPdfText(title), { x: MARGIN, y, size: 12, font: bold, color: ink });
    y -= 16;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.5, color: line });
    y -= 14;
    for (const r of rows) {
      ensureSpace(20);
      const label = cleanPdfText(r.label + (r.locked ? ' (totals only)' : ''));
      page.drawText(label.slice(0, 48), { x: MARGIN, y, size: 10, font, color: ink });
      const kidsText = `${r.kids} ${r.kids === 1 ? 'kid' : 'kids'}`;
      const rateText = showRate && r.rate !== null ? `${Math.round(r.rate)}%` : '';
      const sessText = r.sessions > 0 ? `${r.sessions} ${r.sessions === 1 ? 'session' : 'sessions'}` : '';
      const rightSummary = cleanPdfText([rateText, kidsText, sessText].filter(Boolean).join('  |  '));
      const tw = font.widthOfTextAtSize(rightSummary, 10);
      page.drawText(rightSummary, { x: PAGE_W - MARGIN - tw, y, size: 10, font: bold, color: ink });
      y -= 18;
    }
    y -= 10;
  };

  drawBreakdown('Attendance by program', report.by.program, true);
  drawBreakdown('Attendance by place', report.by.site, true);
  drawBreakdown('Families served by home language', report.by.language.filter((x) => x.kids > 0), false);

  // Follow-ups & Mentoring section
  ensureSpace(120);
  page.drawText('Family follow-ups and mentoring', { x: MARGIN, y, size: 12, font: bold, color: ink });
  y -= 16;
  page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.5, color: line });
  y -= 16;

  const fu = report.followups;
  const m = report.mentoring;
  const summaryLines = [
    `Kids flagged for a call: ${fu.flagged}  |  Families reached: ${fu.reached}  |  Back within 2 weeks: ${fu.back_within_2w}`,
    `Median time from first miss to contact: ${fu.median_days === null ? 'No calls yet' : `${fu.median_days} ${fu.median_days === 1 ? 'day' : 'days'}`}`,
    `Active mentor matches: ${m.active_matches}  |  New matches: ${m.new_matches}  |  Active mentors: ${m.active_mentors} (${m.avg_hours} avg hrs)`,
  ];
  for (const sLine of summaryLines) {
    page.drawText(cleanPdfText(sLine), { x: MARGIN, y, size: 10, font, color: ink });
    y -= 16;
  }
  y -= 10;

  // Data quality provenance box
  ensureSpace(88);
  const dq = report.data_quality;
  page.drawRectangle({ x: MARGIN, y: y - 68, width: CONTENT_W, height: 68, color: wash, borderColor: line, borderWidth: 0.75 });
  page.drawText('Data quality and traceability', { x: MARGIN + 14, y: y - 18, size: 10, font: bold, color: ink });
  page.drawText(
    cleanPdfText(`${report.traced.linked} of ${report.traced.total} attendance lines link to a sheet photo. ${dq.confirmed_pct}% confirmed by staff.`),
    { x: MARGIN + 14, y: y - 36, size: 9.5, font, color: ink },
  );
  page.drawText(
    cleanPdfText(`Built from ${report.generated_from.sheets} sheets, ${report.generated_from.signups} sign-ups, and ${report.generated_from.hours_entries} hours entries (${dq.aliases_learned} spellings learned, ${dq.unresolved} left out).`),
    { x: MARGIN + 14, y: y - 52, size: 9, font, color: inkMuted },
  );

  // Footer
  const pages = doc.getPages();
  pages.forEach((p, idx) => {
    const foot = cleanPdfText(`AttendClear  |  ${report.org}  |  Page ${idx + 1} of ${pages.length}`);
    p.drawText(foot, { x: MARGIN, y: 24, size: 8.5, font, color: inkMuted });
  });

  return doc.save();
}
