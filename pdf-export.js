(function (global) {
  'use strict';

  // Mapa Unicode -> WinAnsi (Windows-1252) para caracteres en español y símbolos de moneda
  const WINANSI_MAP = {
    0x20ac: 0x80, // €
    0x201a: 0x82,
    0x0192: 0x83,
    0x201e: 0x84,
    0x2026: 0x85, // …
    0x2020: 0x86,
    0x2021: 0x87,
    0x02c6: 0x88,
    0x2030: 0x89,
    0x0160: 0x8a,
    0x2039: 0x8b,
    0x0152: 0x8c,
    0x017d: 0x8e,
    0x2018: 0x91,
    0x2019: 0x92,
    0x201c: 0x93,
    0x201d: 0x94,
    0x2022: 0x95, // •
    0x2013: 0x96, // –
    0x2014: 0x97, // —
    0x02dc: 0x98,
    0x2122: 0x99,
    0x0161: 0x9a,
    0x203a: 0x9b,
    0x0153: 0x9c,
    0x017e: 0x9e,
    0x0178: 0x9f,
    0x2192: 0x2d  // → fallback a guion/flecha ASCII si aparece
  };

  function encodeWinAnsi(str) {
    const text = String(str == null ? '' : str)
      .replace(/→/g, '->')
      .replace(/←/g, '<-');
    const bytes = [];
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x20 && code <= 0x7e) {
        if (code === 0x28 || code === 0x29 || code === 0x5c) {
          bytes.push(0x5c); // escape (, ), \
        }
        bytes.push(code);
      } else if (code >= 0xa0 && code <= 0xff) {
        bytes.push(code);
      } else if (WINANSI_MAP[code]) {
        bytes.push(WINANSI_MAP[code]);
      } else if (code === 0x0a || code === 0x0d) {
        bytes.push(0x20);
      } else {
        bytes.push(0x3f); // '?'
      }
    }
    return bytes;
  }

  function asciiBytes(str) {
    const out = new Array(str.length);
    for (let i = 0; i < str.length; i++) {
      out[i] = str.charCodeAt(i) & 0xff;
    }
    return out;
  }

  function pushBytes(target, arr) {
    for (let i = 0; i < arr.length; i++) {
      target.push(arr[i]);
    }
  }

  function fmtNum(n, dec) {
    const d = typeof dec === 'number' ? dec : 2;
    return Number(n || 0).toLocaleString('en-US', {
      minimumFractionDigits: d,
      maximumFractionDigits: d
    });
  }

  function fmtUsd(n) {
    const val = Number(n || 0);
    const sign = val < 0 ? '-' : '';
    return `${sign}USD ${fmtNum(Math.abs(val), 2)}`;
  }

  function fmtOrig(amount, currency) {
    return `${currency === 'BRL' ? 'R$' : currency} ${fmtNum(amount, currency === 'ARS' ? 0 : 2)}`;
  }

  function truncate(str, maxLen) {
    const s = String(str || '').trim();
    if (s.length <= maxLen) return s;
    return s.slice(0, Math.max(0, maxLen - 3)) + '...';
  }

  function wrapText(str, maxChars) {
    const words = String(str || '').trim().split(/\s+/);
    const lines = [];
    let current = '';
    for (const w of words) {
      if (!current) {
        current = w;
      } else if ((current + ' ' + w).length <= maxChars) {
        current += ' ' + w;
      } else {
        lines.push(current);
        current = w;
      }
    }
    if (current) lines.push(current);
    return lines.length ? lines : [''];
  }

  class PdfBuilder {
    constructor() {
      this.pageWidth = 595.28; // A4
      this.pageHeight = 841.89;
      this.margin = 38;
      this.pages = [];
      this.currentOps = [];
      this.y = this.pageHeight - this.margin;
      this.newPage();
    }

    newPage() {
      if (this.currentOps.length > 0) {
        this.pages.push(this.currentOps);
      }
      this.currentOps = [];
      this.y = this.pageHeight - this.margin;
    }

    ensureSpace(needed) {
      if (this.y - needed < 46) {
        this.newPage();
        return true;
      }
      return false;
    }

    setFillRgb(r, g, b) {
      this.currentOps.push(asciiBytes(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg\n`));
    }

    setStrokeRgb(r, g, b) {
      this.currentOps.push(asciiBytes(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG\n`));
    }

    drawRect(x, yBottom, w, h, fillRgb, strokeRgb) {
      let cmd = '';
      if (fillRgb) {
        cmd += `${fillRgb[0].toFixed(3)} ${fillRgb[1].toFixed(3)} ${fillRgb[2].toFixed(3)} rg\n`;
      }
      if (strokeRgb) {
        cmd += `${strokeRgb[0].toFixed(3)} ${strokeRgb[1].toFixed(3)} ${strokeRgb[2].toFixed(3)} RG 0.6 w\n`;
      }
      cmd += `${x.toFixed(2)} ${yBottom.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re `;
      cmd += fillRgb && strokeRgb ? 'B\n' : fillRgb ? 'f\n' : 'S\n';
      this.currentOps.push(asciiBytes(cmd));
    }

    drawLine(x1, y1, x2, y2, rgb) {
      const c = rgb || [0.85, 0.88, 0.92];
      const cmd = `${c[0].toFixed(3)} ${c[1].toFixed(3)} ${c[2].toFixed(3)} RG 0.6 w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S\n`;
      this.currentOps.push(asciiBytes(cmd));
    }

    drawText(text, x, y, options) {
      const opts = options || {};
      const font = opts.bold ? '/F2' : '/F1';
      const size = opts.size || 9.5;
      const color = opts.color || [0.06, 0.09, 0.16];
      const encoded = encodeWinAnsi(text);

      const line = [];
      pushBytes(line, asciiBytes(`BT ${font} ${size.toFixed(1)} Tf `));
      pushBytes(line, asciiBytes(`${color[0].toFixed(3)} ${color[1].toFixed(3)} ${color[2].toFixed(3)} rg `));
      pushBytes(line, asciiBytes(`1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (`));
      pushBytes(line, encoded);
      pushBytes(line, asciiBytes(`) Tj ET\n`));
      this.currentOps.push(line);
    }

    measureWidth(text, size, bold) {
      const s = String(text || '');
      let units = 0;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === ' ' || ch === '.' || ch === ',' || ch === ':' || ch === ';' || ch === 'i' || ch === 'l' || ch === '!') {
          units += 0.28;
        } else if (ch === 'f' || ch === 't' || ch === 'r' || ch === 'j' || ch === '(' || ch === ')' || ch === '-') {
          units += 0.34;
        } else if (ch >= '0' && ch <= '9') {
          units += 0.556;
        } else if (ch === 'M' || ch === 'W' || ch === 'm' || ch === 'w' || ch === '%') {
          units += 0.82;
        } else if (ch >= 'A' && ch <= 'Z') {
          units += 0.68;
        } else {
          units += 0.51;
        }
      }
      return units * size * (bold ? 1.05 : 1.0);
    }

    drawRightText(text, rightX, y, options) {
      const opts = options || {};
      const size = opts.size || 9.5;
      const width = this.measureWidth(text, size, Boolean(opts.bold));
      this.drawText(text, rightX - width, y, opts);
    }

    buildPdfBytes() {
      if (this.currentOps.length > 0) {
        this.pages.push(this.currentOps);
        this.currentOps = [];
      }

      // Agregar pie de página a cada página
      const totalPages = this.pages.length;
      for (let i = 0; i < totalPages; i++) {
        this.currentOps = this.pages[i];
        this.drawLine(this.margin, 32, this.pageWidth - this.margin, 32, [0.85, 0.88, 0.92]);
        this.drawText('ViajeControl · Reporte de Cierre en USD', this.margin, 20, {
          size: 8,
          color: [0.42, 0.48, 0.56]
        });
        this.drawRightText(`Página ${i + 1} de ${totalPages}`, this.pageWidth - this.margin, 20, {
          size: 8,
          color: [0.42, 0.48, 0.56]
        });
      }

      // Estructura PDF 1.4:
      // 1: Catalog
      // 2: Pages
      // 3: Font F1 (Helvetica + WinAnsiEncoding)
      // 4: Font F2 (Helvetica-Bold + WinAnsiEncoding)
      // 5.. : por cada página -> Page obj + Content stream obj
      const objects = [];
      const addObject = (byteArr) => {
        objects.push(byteArr);
        return objects.length; // 1-based object number
      };

      const catalogId = addObject([]);
      const pagesId = addObject([]);
      const font1Id = addObject(
        asciiBytes('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
      );
      const font2Id = addObject(
        asciiBytes('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')
      );

      const pageIds = [];
      for (const ops of this.pages) {
        const streamBytes = [];
        for (const chunk of ops) {
          pushBytes(streamBytes, chunk);
        }
        const contentObj = [];
        pushBytes(contentObj, asciiBytes(`<< /Length ${streamBytes.length} >>\nstream\n`));
        pushBytes(contentObj, streamBytes);
        pushBytes(contentObj, asciiBytes('endstream'));
        const contentId = addObject(contentObj);

        const pageObj = asciiBytes(
          `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${this.pageWidth.toFixed(2)} ${this.pageHeight.toFixed(2)}] ` +
          `/Resources << /Font << /F1 ${font1Id} 0 R /F2 ${font2Id} 0 R >> >> /Contents ${contentId} 0 R >>`
        );
        const pageId = addObject(pageObj);
        pageIds.push(pageId);
      }

      objects[catalogId - 1] = asciiBytes(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
      objects[pagesId - 1] = asciiBytes(
        `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`
      );

      const out = [];
      pushBytes(out, asciiBytes('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'));

      const offsets = [0];
      for (let i = 0; i < objects.length; i++) {
        offsets.push(out.length);
        pushBytes(out, asciiBytes(`${i + 1} 0 obj\n`));
        pushBytes(out, objects[i]);
        pushBytes(out, asciiBytes('\nendobj\n'));
      }

      const xrefOffset = out.length;
      pushBytes(out, asciiBytes(`xref\n0 ${objects.length + 1}\n`));
      pushBytes(out, asciiBytes('0000000000 65535 f \n'));
      for (let i = 1; i < offsets.length; i++) {
        const offStr = String(offsets[i]).padStart(10, '0');
        pushBytes(out, asciiBytes(`${offStr} 00000 n \n`));
      }

      pushBytes(
        out,
        asciiBytes(
          `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`
        )
      );

      return new Uint8Array(out);
    }
  }

  function generateTripPdf(state, metrics) {
    const pdf = new PdfBuilder();
    const M = pdf.margin;
    const W = pdf.pageWidth - M * 2;

    // HEADER BANNER
    pdf.drawRect(M, pdf.y - 62, W, 62, [0.06, 0.14, 0.31], null);
    pdf.drawText('CIERRE DE VIAJE · RESUMEN FINANCIERO EN USD', M + 14, pdf.y - 20, {
      size: 8.5,
      bold: true,
      color: [0.68, 0.81, 0.98]
    });
    pdf.drawText(truncate(state.tripName || 'Mi Viaje', 55), M + 14, pdf.y - 39, {
      size: 15,
      bold: true,
      color: [1, 1, 1]
    });
    pdf.drawText(
      `Fechas: ${state.startDate} al ${state.endDate} (${state.days.length} días) · Estado: ${state.isClosed ? 'CERRADO' : 'EN CURSO'}`,
      M + 14,
      pdf.y - 54,
      { size: 8.8, color: [0.88, 0.92, 0.98] }
    );
    pdf.y -= 76;

    // RESUMEN KPI EN 4 CAJAS
    const boxW = (W - 18) / 4;
    const boxH = 52;
    const balanceLabel = metrics.remainingTrip >= 0 ? 'Saldo a favor final' : 'Saldo en contra final';
    const balanceColor = metrics.remainingTrip >= 0 ? [0.02, 0.55, 0.38] : [0.82, 0.15, 0.15];

    const kpis = [
      {
        label: 'PRESUPUESTO TOTAL',
        val: fmtUsd(metrics.totalBudget),
        sub: `Prom: ${fmtUsd(metrics.avgDailyBudget)}/día`,
        color: [0.06, 0.09, 0.16]
      },
      {
        label: 'GASTADO TOTAL',
        val: fmtUsd(metrics.totalCommitted),
        sub: `Conf: ${fmtUsd(metrics.totalConfirmed)} · Est: ${fmtUsd(metrics.totalEstimatedActivities)}`,
        color: [0.06, 0.09, 0.16]
      },
      {
        label: 'PENDIENTE A PAGAR',
        val: fmtUsd(metrics.totalPending),
        sub: `Activ. est: ${fmtUsd(metrics.totalEstimatedActivities)}`,
        color: [0.75, 0.42, 0.03]
      },
      {
        label: balanceLabel.toUpperCase(),
        val: `${metrics.remainingTrip >= 0 ? '+' : ''}${fmtUsd(metrics.remainingTrip)}`,
        sub: metrics.remainingTrip >= 0 ? 'Ahorro s/ presupuesto' : 'Exceso s/ presupuesto',
        color: balanceColor
      }
    ];

    kpis.forEach((k, idx) => {
      const bx = M + idx * (boxW + 6);
      pdf.drawRect(bx, pdf.y - boxH, boxW, boxH, [0.97, 0.98, 0.99], [0.86, 0.89, 0.93]);
      pdf.drawText(k.label, bx + 8, pdf.y - 14, { size: 6.8, bold: true, color: [0.39, 0.45, 0.55] });
      pdf.drawText(k.val, bx + 8, pdf.y - 31, { size: 10.8, bold: true, color: k.color });
      pdf.drawText(k.sub, bx + 8, pdf.y - 44, { size: 7.3, color: [0.39, 0.45, 0.55] });
    });
    pdf.y -= boxH + 18;

    // SECCIÓN 1: DESGLOSE POR LAS 7 CATEGORÍAS
    pdf.ensureSpace(150);
    pdf.drawText('1. Desglose por Categoría (Presupuestado vs. Gastado)', M, pdf.y, {
      size: 11,
      bold: true,
      color: [0.06, 0.14, 0.31]
    });
    pdf.y -= 14;

    // Header tabla categorías
    pdf.drawRect(M, pdf.y - 18, W, 18, [0.93, 0.95, 0.98], [0.83, 0.86, 0.91]);
    pdf.drawText('Categoría', M + 6, pdf.y - 12, { size: 8, bold: true });
    pdf.drawRightText('Presup.', M + 210, pdf.y - 12, { size: 8, bold: true });
    pdf.drawRightText('Confirmado', M + 285, pdf.y - 12, { size: 8, bold: true });
    pdf.drawRightText('A pagar + Est.', M + 355, pdf.y - 12, { size: 8, bold: true });
    pdf.drawRightText('Total USD', M + 425, pdf.y - 12, { size: 8, bold: true });
    pdf.drawRightText('Ahorro / Exc.', M + W - 6, pdf.y - 12, { size: 8, bold: true });
    pdf.y -= 18;

    let totalCatBudget = 0;
    metrics.categoryTotals.forEach((cat) => {
      pdf.ensureSpace(20);
      totalCatBudget += Number(cat.budget || 0);
      const hasBudget = cat.budget > 0;
      const isFavor = cat.balance >= 0;
      const difText = hasBudget
        ? `${isFavor ? '+' : ''}${fmtUsd(cat.balance)} (${isFavor ? 'Ahorro' : 'Exc.'})`
        : '—';
      const difColor = hasBudget ? (isFavor ? [0.02, 0.52, 0.35] : [0.8, 0.14, 0.14]) : [0.45, 0.5, 0.58];

      pdf.drawRect(M, pdf.y - 17, W, 17, [1, 1, 1], [0.89, 0.91, 0.95]);
      pdf.drawText(cat.category, M + 6, pdf.y - 12, { size: 8.2, bold: true });
      pdf.drawRightText(hasBudget ? fmtUsd(cat.budget) : '—', M + 210, pdf.y - 12, { size: 8.1 });
      pdf.drawRightText(fmtUsd(cat.confirmed), M + 285, pdf.y - 12, { size: 8.1, color: [0.02, 0.52, 0.35] });
      pdf.drawRightText(fmtUsd(Number(cat.pending || 0) + Number(cat.estimated || 0)), M + 355, pdf.y - 12, { size: 8.1, color: [0.75, 0.42, 0.03] });
      pdf.drawRightText(fmtUsd(cat.total), M + 425, pdf.y - 12, { size: 8.1, bold: true });
      pdf.drawRightText(difText, M + W - 6, pdf.y - 12, { size: 7.7, bold: hasBudget, color: difColor });
      pdf.y -= 17;
    });

    // Fila total categorías
    const totalCatDiff = totalCatBudget - metrics.totalCommitted;
    pdf.drawRect(M, pdf.y - 18, W, 18, [0.95, 0.97, 0.99], [0.8, 0.84, 0.89]);
    pdf.drawText('TOTAL GENERAL', M + 6, pdf.y - 12, { size: 8.2, bold: true });
    pdf.drawRightText(totalCatBudget > 0 ? fmtUsd(totalCatBudget) : '—', M + 210, pdf.y - 12, { size: 8.2, bold: true });
    pdf.drawRightText(fmtUsd(metrics.totalConfirmed), M + 285, pdf.y - 12, { size: 8.2, bold: true });
    pdf.drawRightText(fmtUsd(metrics.totalPending + metrics.totalEstimatedActivities), M + 355, pdf.y - 12, { size: 8.2, bold: true });
    pdf.drawRightText(fmtUsd(metrics.totalCommitted), M + 425, pdf.y - 12, { size: 8.2, bold: true });
    pdf.drawRightText(
      totalCatBudget > 0 ? `${totalCatDiff >= 0 ? '+' : ''}${fmtUsd(totalCatDiff)}` : '—',
      M + W - 6,
      pdf.y - 12,
      { size: 8.2, bold: true, color: totalCatDiff >= 0 ? [0.02, 0.52, 0.35] : [0.8, 0.14, 0.14] }
    );
    pdf.y -= 32;

    // SECCIÓN 2: DETALLE DÍA POR DÍA
    pdf.ensureSpace(70);
    pdf.drawText('2. Resumen Día por Día (Presupuesto, Gastado y Saldo)', M, pdf.y, {
      size: 11,
      bold: true,
      color: [0.06, 0.14, 0.31]
    });
    pdf.y -= 14;

    const drawDayTableHeader = () => {
      pdf.drawRect(M, pdf.y - 18, W, 18, [0.93, 0.95, 0.98], [0.83, 0.86, 0.91]);
      pdf.drawText('Día / Fecha', M + 6, pdf.y - 12, { size: 8, bold: true });
      pdf.drawText('Destino / Nota', M + 102, pdf.y - 12, { size: 8, bold: true });
      pdf.drawRightText('Presup.', M + 295, pdf.y - 12, { size: 8, bold: true });
      pdf.drawRightText('Conf.', M + 355, pdf.y - 12, { size: 8, bold: true });
      pdf.drawRightText('A pagar + Est.', M + 415, pdf.y - 12, { size: 8, bold: true });
      pdf.drawRightText('Saldo día', M + W - 6, pdf.y - 12, { size: 8, bold: true });
      pdf.y -= 18;
    };

    drawDayTableHeader();

    metrics.daySummaries.forEach((d) => {
      if (pdf.ensureSpace(22)) {
        drawDayTableHeader();
      }
      const isFavor = d.balanceUsd >= 0;
      const balText = `${isFavor ? '+' : ''}${fmtUsd(d.balanceUsd)} (${isFavor ? 'A favor' : 'En contra'})`;
      const balColor = isFavor ? [0.02, 0.52, 0.35] : [0.8, 0.14, 0.14];

      pdf.drawRect(M, pdf.y - 18, W, 18, [1, 1, 1], [0.9, 0.92, 0.95]);
      pdf.drawText(`Día ${d.dayNumber} · ${d.date}`, M + 6, pdf.y - 12, { size: 8, bold: true });
      pdf.drawText(truncate(d.city || d.notes || '—', 26), M + 102, pdf.y - 12, { size: 8 });
      pdf.drawRightText(fmtUsd(d.dailyBudgetUsd), M + 295, pdf.y - 12, { size: 8 });
      pdf.drawRightText(fmtUsd(d.confirmedUsd), M + 355, pdf.y - 12, { size: 8 });
      pdf.drawRightText(fmtUsd(Number(d.pendingUsd || 0) + Number(d.estimatedDayUsd || 0)), M + 415, pdf.y - 12, { size: 8 });
      pdf.drawRightText(balText, M + W - 6, pdf.y - 12, { size: 7.7, bold: true, color: balColor });
      pdf.y -= 18;
    });

    pdf.y -= 18;

    // SECCIÓN 3: DETALLE COMPLETO DE ACTIVIDADES / RESERVAS (CONFIRMADO Y A PAGAR)
    pdf.ensureSpace(70);
    pdf.drawText('3. Detalle de Actividades y Reservas (Confirmadas, A pagar y Estimadas)', M, pdf.y, {
      size: 11,
      bold: true,
      color: [0.06, 0.14, 0.31]
    });
    pdf.y -= 14;

    const drawActTableHeader = () => {
      pdf.drawRect(M, pdf.y - 18, W, 18, [0.93, 0.95, 0.98], [0.83, 0.86, 0.91]);
      pdf.drawText('Fecha / Hora', M + 5, pdf.y - 12, { size: 7.8, bold: true });
      pdf.drawText('Actividad / Categoría', M + 80, pdf.y - 12, { size: 7.8, bold: true });
      pdf.drawText('Estado', M + 275, pdf.y - 12, { size: 7.8, bold: true });
      pdf.drawRightText('Orig.', M + 385, pdf.y - 12, { size: 7.8, bold: true });
      pdf.drawRightText('Cotiz.', M + 444, pdf.y - 12, { size: 7.8, bold: true });
      pdf.drawRightText('USD', M + W - 5, pdf.y - 12, { size: 7.8, bold: true });
      pdf.y -= 18;
    };

    const committedActs = [...state.activities]
      .filter((a) => a.status === 'confirmado' || a.status === 'a_pagar' || a.status === 'estimado')
      .sort((a, b) => a.date.localeCompare(b.date) || (a.time || '99:99').localeCompare(b.time || '99:99'));

    if (committedActs.length === 0) {
      pdf.drawText('No hay reservas o gastos confirmados en este viaje.', M, pdf.y - 12, { size: 9, color: [0.45, 0.5, 0.58] });
      pdf.y -= 24;
    } else {
      drawActTableHeader();
      committedActs.forEach((act) => {
        const titleLines = wrapText(`${act.title} (${act.category})`, 36);
        const rowH = Math.max(18, titleLines.length * 10 + 8);
        if (pdf.ensureSpace(rowH + 4)) {
          drawActTableHeader();
        }
        pdf.drawRect(M, pdf.y - rowH, W, rowH, [1, 1, 1], [0.9, 0.92, 0.95]);
        pdf.drawText(`${act.date}${act.time ? ' ' + act.time : ''}`, M + 5, pdf.y - 12, { size: 7.6 });
        titleLines.forEach((ln, idx) => {
          pdf.drawText(ln, M + 80, pdf.y - 11 - idx * 10, { size: 7.8, bold: idx === 0 });
        });
        const isConf = act.status === 'confirmado';
        const isEst = act.status === 'estimado';
        pdf.drawText(isConf ? 'Confirmado' : isEst ? 'Estimado' : 'A pagar', M + 275, pdf.y - 12, {
          size: 7.7,
          bold: true,
          color: isConf ? [0.02, 0.52, 0.35] : isEst ? [0.22, 0.19, 0.64] : [0.75, 0.42, 0.03]
        });
        pdf.drawRightText(fmtOrig(act.amount, act.currency), M + 385, pdf.y - 12, { size: 7.8 });
        pdf.drawRightText(act.currency === 'USD' ? '1.00' : fmtNum(act.exchangeRate, 2), M + 444, pdf.y - 12, {
          size: 7.8
        });
        pdf.drawRightText(fmtUsd(act.amountUsd), M + W - 5, pdf.y - 12, { size: 7.9, bold: true });
        pdf.y -= rowH;
      });
    }

    pdf.y -= 16;

    // SECCIÓN 4: ACTIVIDADES PLANIFICADAS (ESTIMADAS SIN CONFIRMAR)
    pdf.ensureSpace(70);
    pdf.drawText('4. Actividades Estimadas (incluidas en el gasto, falta confirmar el pago)', M, pdf.y, {
      size: 11,
      bold: true,
      color: [0.06, 0.14, 0.31]
    });
    pdf.y -= 14;

    const estimatedActs = [...state.activities]
      .filter((a) => a.status === 'estimado')
      .sort((a, b) => a.date.localeCompare(b.date) || (a.time || '99:99').localeCompare(b.time || '99:99'));

    if (estimatedActs.length === 0) {
      pdf.drawText('Todas las actividades ya fueron confirmadas o no hay estimados pendientes.', M, pdf.y - 12, { size: 9, color: [0.45, 0.5, 0.58] });
      pdf.y -= 20;
    } else {
      estimatedActs.forEach((act) => {
        pdf.ensureSpace(20);
        pdf.drawRect(M, pdf.y - 17, W, 17, [1, 1, 1], [0.9, 0.92, 0.95]);
        const timeTxt = act.time ? ` ${act.time}` : '';
        pdf.drawText(`${act.date}${timeTxt}`, M + 6, pdf.y - 12, { size: 7.8 });
        pdf.drawText(truncate(`${act.title} [${act.category}]`, 46), M + 84, pdf.y - 12, { size: 7.8 });
        pdf.drawText('Estimada', M + 340, pdf.y - 12, {
          size: 7.6,
          color: [0.25, 0.32, 0.7]
        });
        pdf.drawRightText(
          `${fmtOrig(act.amount, act.currency)} (${fmtUsd(act.amountUsd)})`,
          M + W - 6,
          pdf.y - 12,
          { size: 7.7 }
        );
        pdf.y -= 17;
      });
    }

    const bytes = pdf.buildPdfBytes();
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const slug = (state.tripName || 'viaje')
      .toLowerCase()
      .replace(/[^a-z0-9]+/gi, '_')
      .replace(/^_+|_+$/g, '');
    const fileName = `Resumen_${slug || 'viaje'}_${state.startDate}.pdf`;

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    return fileName;
  }

  global.ViajePdf = {
    generateTripPdf
  };
})(window);
