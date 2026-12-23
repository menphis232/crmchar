import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { get } from '../db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadDir = path.join(__dirname, '..', '..', 'uploads');
const TVM_LOGO_PATH = path.join(__dirname, '..', 'assets', 'tvm-logo.png');

/**
 * PDFKit 0.19 detecta mal el espacio de color de los JPEG (lee el ID del componente
 * en vez del número de componentes) y los marca como escala de grises: se ven en
 * blanco y negro. Convertimos todas las imágenes a PNG sRGB antes de incrustarlas.
 */
async function toPdfPng(buf, maxSize = 400) {
  if (!buf) return null;
  try {
    return await sharp(buf)
      .rotate()
      .toColourspace('srgb')
      .resize({ width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
      .png({ compressionLevel: 9 })
      .toBuffer();
  } catch {
    return buf;
  }
}

async function loadLogoBuffer(logoUrl) {
  if (!logoUrl) return null;
  if (logoUrl.startsWith('/uploads/')) {
    const rel = logoUrl.replace(/^\/uploads\//, '').replace(/\.\./g, '');
    const fullPath = path.join(uploadDir, rel);
    if (fs.existsSync(fullPath)) return toPdfPng(fs.readFileSync(fullPath));
    const flatPath = path.join(uploadDir, path.basename(logoUrl));
    if (fs.existsSync(flatPath)) return toPdfPng(fs.readFileSync(flatPath));
    return null;
  }
  try {
    const response = await fetch(logoUrl);
    if (response.ok) return toPdfPng(Buffer.from(await response.arrayBuffer()));
  } catch {
    return null;
  }
  return null;
}

async function resolvePdfLogoBuffer(concesionaria) {
  const settings = concesionaria?.pdf_settings || {};
  const candidates = [
    settings.logoUrl,
    concesionaria?.logo_url,
  ].filter(Boolean);

  for (const logoUrl of candidates) {
    const logoBuffer = await loadLogoBuffer(logoUrl);
    if (logoBuffer) return logoBuffer;
  }

  if (fs.existsSync(TVM_LOGO_PATH)) {
    return fs.readFileSync(TVM_LOGO_PATH);
  }

  return null;
}

const CONCESIONARIA_DEFAULT_LAYOUT = ['header', 'title', 'client', 'auto', 'financial', 'items', 'footer'];
const GESTOR_DEFAULT_LAYOUT = ['header', 'title', 'client', 'tramite', 'includes', 'requirements', 'bonus', 'total', 'footer'];

function parseChecklistForPdf(val) {
  if (!val) return [];
  let arr = val;
  if (typeof val === 'string') {
    try { arr = JSON.parse(val); } catch { return []; }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => {
      if (typeof item === 'string') return { text: item, checked: true };
      return { text: String(item?.text || '').trim(), checked: item?.checked !== false };
    })
    .filter((item) => item.text && item.checked);
}

/** Dibuja un ícono vectorial estilo ✅ (cuadro verde redondeado con palomita blanca). */
function drawGreenCheckBadge(doc, x, y, size = 10) {
  doc.save();
  doc.roundedRect(x, y, size, size, 2.5).fill('#16a34a');
  doc
    .moveTo(x + size * 0.22, y + size * 0.54)
    .lineTo(x + size * 0.43, y + size * 0.74)
    .lineTo(x + size * 0.79, y + size * 0.28)
    .lineWidth(1.5)
    .lineCap('round')
    .lineJoin('round')
    .strokeColor('#ffffff')
    .stroke();
  doc.restore();
}

function renderChecklistBlock(doc, title, items, GOLD, BLACK) {
  if (!items.length) return;
  const x = 40;
  const w = 515;
  if (doc.y > 725) doc.addPage();
  const titleY = doc.y;
  doc.rect(x, titleY + 1, 3, 11).fill(GOLD);
  doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(10).text(title, x + 10, titleY);
  doc.moveDown(0.35);
  doc.font('Helvetica');
  for (const item of items) {
    if (doc.y > 760) doc.addPage();
    const rowY = doc.y;
    drawGreenCheckBadge(doc, x + 10, rowY + 0.5, 9.5);
    doc.fillColor('#262933').font('Helvetica').fontSize(9).text(item.text, x + 25, rowY, { width: w - 30, lineGap: 1.5 });
    doc.moveDown(0.2);
  }
  doc.moveDown(0.45);
}

/** Busca la foto del servicio (por gestor_service_id o coincidencia de título). */
async function resolveServiceImageBuffer(deal, quote, orgUser) {
  let imgUrl = quote?.service_image_url || quote?.serviceImageUrl || deal?.service_image_url || deal?.serviceImageUrl || null;
  if (!imgUrl && deal?.gestor_service_id) {
    try {
      const row = await get('SELECT image_url FROM gestor_services WHERE id = ? LIMIT 1', [deal.gestor_service_id]);
      if (row?.image_url) imgUrl = row.image_url;
    } catch { /* ignore */ }
  }
  if (!imgUrl && deal?.title) {
    try {
      const title = String(deal.title).trim();
      const row = await get(
        `SELECT gs.image_url
         FROM gestor_services gs
         LEFT JOIN gestores g ON g.id = gs.gestor_id
         WHERE gs.image_url IS NOT NULL AND gs.image_url <> ''
           AND (
             TRIM(gs.name) = ?
             OR TRIM(gs.name) LIKE CONCAT(?, ' %')
             OR TRIM(gs.name) LIKE CONCAT(?, '|%')
             OR TRIM(gs.name) LIKE CONCAT(?, ' |%')
             OR ? LIKE CONCAT(TRIM(gs.name), '%')
           )
         ORDER BY
           (g.user_id = ?) DESC,
           (TRIM(gs.name) = ?) DESC,
           LENGTH(TRIM(gs.name)) ASC
         LIMIT 1`,
        [title, title, title, title, title, orgUser?.id || '', title],
      );
      if (row?.image_url) imgUrl = row.image_url;
    } catch { /* ignore */ }
  }
  if (!imgUrl) return null;
  const raw = await loadLogoBuffer(imgUrl);
  return normalizeServiceImage(raw);
}

/**
 * Normaliza la foto del trámite antes de incrustarla en el PDF:
 * - corrige orientación EXIF y convierte a sRGB (evita tonos grises/lavados),
 * - aplana transparencia sobre blanco (PNG con alfa o gamma),
 * - ajusta la imagen COMPLETA dentro de la caja 56x40 pt (sin recortar títulos ni sujetos),
 *   con relleno blanco donde haga falta,
 * - reduce (nunca agranda) a ~2.5x el tamaño que se ve en el PDF con filtro Lanczos,
 *   así el visor no hace aliasing (granulado) al mostrarla pequeña.
 */
async function normalizeServiceImage(buf) {
  if (!buf) return null;
  try {
    return await sharp(buf)
      .rotate()
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .resize({
        width: 180,
        height: 128,
        fit: 'contain',
        background: '#ffffff',
        withoutEnlargement: true,
        kernel: 'lanczos3',
      })
      .png({ compressionLevel: 9 })
      .toBuffer();
  } catch {
    return null;
  }
}

/** Dibuja una imagen rectangular con esquinas redondeadas y recorte cover. */
function drawRoundedImageCover(doc, buf, x, y, boxW, boxH, radius = 8) {
  const img = doc.openImage(buf);
  const scale = Math.max(boxW / img.width, boxH / img.height);
  const w = img.width * scale;
  const h = img.height * scale;
  const ox = x + (boxW - w) / 2;
  const oy = y + (boxH - h) / 2;
  doc.save();
  doc.roundedRect(x, y, boxW, boxH, radius).clip();
  doc.image(buf, ox, oy, { width: w, height: h });
  doc.restore();
}

const CONCESIONARIA_DEFAULT_FOOTER =
  'Esta cotización es de carácter informativo y está sujeta a cambios sin previo aviso. Los cálculos de financiamiento pueden variar dependiendo del historial crediticio del solicitante.';

const GESTOR_DEFAULT_FOOTER =
  'Esta cotización es de carácter informativo y está sujeta a cambios sin previo aviso. El servicio puede variar según requisitos adicionales del trámite.';

function parseQuoteItems(quote) {
  let items = [];
  try {
    items = typeof quote?.items === 'string' ? JSON.parse(quote.items) : (quote?.items || []);
  } catch {
    items = [];
  }
  return Array.isArray(items) ? items : [];
}

function parseItemLine(item) {
  const label = String(item?.label || item?.name || item?.text || '').trim();
  if (!label) return null;
  const raw = Number(item?.price ?? item?.amount) || 0;
  const op = item?.op === 'subtract' || item?.sign === -1 || raw < 0 ? 'subtract' : 'add';
  const quantity = Math.max(1, Math.round(Number(item?.quantity ?? item?.qty) || 1));
  const storedPrice = Math.abs(raw);
  const storedUnit = Math.abs(Number(item?.unitPrice ?? item?.unit_price) || 0);
  const unitPrice = storedUnit > 0
    ? storedUnit
    : (quantity > 1 && storedPrice > 0 ? storedPrice / quantity : storedPrice);
  const amount = Math.round(quantity * unitPrice * 100) / 100;
  return { label, quantity, unitPrice, amount, op, kind: item?.kind || item?.role || null };
}

function parseTramites(quote, deal) {
  const fromItems = parseQuoteItems(quote)
    .filter((item) => item?.kind === 'tramite' || item?.role === 'tramite')
    .map(parseItemLine)
    .filter(Boolean);
  if (fromItems.length) return fromItems;
  const title = String(deal?.title || '').trim();
  return title ? [{ label: title, quantity: 1, unitPrice: 0, amount: 0, op: 'add' }] : [];
}

function parseAmountLines(quote, deal) {
  const items = parseQuoteItems(quote);
  const lines = items.map(parseItemLine).filter(Boolean);

  if (!lines.length) {
    const fallback = Number(quote?.total || deal?.estimated_value || 0) || 0;
    if (fallback > 0) lines.push({ label: 'Servicio', quantity: 1, unitPrice: fallback, amount: fallback, op: 'add' });
  }
  return lines;
}

function sumAmountLines(lines) {
  const total = (lines || []).reduce((sum, line) => (
    line.op === 'subtract' ? sum - Number(line.amount || 0) : sum + Number(line.amount || 0)
  ), 0);
  return Math.max(0, Math.round(total * 100) / 100);
}

function formatAmountLineLabel(line) {
  const qty = Math.max(1, Number(line.quantity) || 1);
  if (qty <= 1) return line.label;
  const unit = Number(line.unitPrice || 0).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${line.label}  × ${qty}  ·  $${unit} c/u`;
}

function isGestorRole(role) {
  return role === 'gestor';
}

function normalizePdfLayout(layout, role) {
  const isGestor = isGestorRole(role);
  const allowed = new Set(isGestor ? GESTOR_DEFAULT_LAYOUT : CONCESIONARIA_DEFAULT_LAYOUT);
  const defaultLayout = isGestor ? GESTOR_DEFAULT_LAYOUT : CONCESIONARIA_DEFAULT_LAYOUT;
  const source = Array.isArray(layout) && layout.length > 0 ? layout : defaultLayout;
  const legacyGestorSkip = new Set(['auto', 'items', 'financial']);
  const filtered = source.filter((id) => {
    if (isGestor && legacyGestorSkip.has(id)) return false;
    return allowed.has(id) && !(isGestor && id === 'auto');
  });
  for (const id of defaultLayout) {
    if (!filtered.includes(id)) filtered.push(id);
  }
  if (isGestor) {
    const totalIdx = filtered.indexOf('total');
    const footerIdx = filtered.indexOf('footer');
    if (totalIdx >= 0 && footerIdx >= 0 && totalIdx > footerIdx) {
      filtered.splice(totalIdx, 1);
      filtered.splice(footerIdx, 0, 'total');
    }
    if (!filtered.includes('total')) {
      const fIdx = filtered.indexOf('footer');
      if (fIdx >= 0) filtered.splice(fIdx, 0, 'total');
      else filtered.push('total');
    }
  }
  return filtered;
}

function formatMoney(value) {
  return `$${Number(value || 0).toLocaleString('es-MX', { minimumFractionDigits: 2 })} MXN`;
}

const PDF_LOGO_BOX_PT = 48;

/** Escala el logo con recorte circular tipo object-fit: cover (como la vista previa). */
function drawPdfLogoCover(doc, logoBuffer, x, y, boxSize = PDF_LOGO_BOX_PT) {
  const img = doc.openImage(logoBuffer);
  const scale = Math.max(boxSize / img.width, boxSize / img.height);
  const w = img.width * scale;
  const h = img.height * scale;
  const ox = x + (boxSize - w) / 2;
  const oy = y + (boxSize - h) / 2;
  const radius = boxSize / 2;
  doc.save();
  doc.circle(x + radius, y + radius, radius).clip();
  doc.image(logoBuffer, ox, oy, { width: w, height: h });
  doc.restore();
  return boxSize;
}

/**
 * Generates a PDF Quote and pipes it to the provided writable stream (e.g., HTTP Response).
 * @param {Object} deal - Deal data (includes contact and auto details if available)
 * @param {Object} quote - Quote data (id, total, items, valid_until, etc)
 * @param {Object} orgUser - User details of the org (including pdf_settings, role)
 * @param {WritableStream} res - Express response stream
 */
export async function generateQuotePdf(deal, quote, orgUser, res) {
  const concesionaria = orgUser;
  const isGestor = isGestorRole(orgUser?.role);
  const doc = new PDFDocument({ margin: 40, size: 'A4' });

  // Pipe its output to the response
  doc.pipe(res);

  // Settings parsing
  const settings = concesionaria?.pdf_settings || {};
  const layout = normalizePdfLayout(settings.layout, orgUser?.role);

  // Colors
  const GOLD = settings.primaryColor || '#c8a94a';
  const GREEN = '#006847';
  const BLACK = '#111111';
  const GRAY = '#555555';

  const footerText = settings.footerText || (isGestor ? GESTOR_DEFAULT_FOOTER : CONCESIONARIA_DEFAULT_FOOTER);

  // Acento superior en toda la hoja
  doc.rect(0, 0, doc.page.width, 6).fill(GOLD);
  doc.y = 26;

  // Block definitions
  const blocks = {
    header: async () => {
      let logoLoaded = false;
      const headerStartY = doc.y;
      try {
        const logoBuffer = await resolvePdfLogoBuffer(concesionaria);
        if (logoBuffer) {
          drawPdfLogoCover(doc, logoBuffer, 40, headerStartY, 46);
          logoLoaded = true;
        }
      } catch (err) {
        console.warn('Could not load PDF logo:', err.message);
      }

      const textX = logoLoaded ? 98 : 40;
      if (!logoLoaded) {
        doc
          .fillColor(GREEN)
          .font('Helvetica-Bold')
          .fontSize(18)
          .text('TRÁMITES', textX, headerStartY, { continued: true })
          .fillColor(GOLD)
          .text('VEHICULARES', { continued: true })
          .fillColor(GREEN)
          .text('.mx');
      } else {
        doc
          .fillColor(BLACK)
          .font('Helvetica-Bold')
          .fontSize(13)
          .text(concesionaria?.name || (isGestor ? 'Gestoría Autorizada' : 'Concesionaria Autorizada'), textX, headerStartY + 8, { width: 250 });
      }

      doc
        .fillColor(GRAY)
        .font('Helvetica')
        .fontSize(9)
        .text(concesionaria?.email || 'contacto@tramitesvehiculares.mx', textX, logoLoaded ? headerStartY + 26 : doc.y + 2, { width: 250 });

      // Etiqueta de cotización a la derecha del encabezado
      const createdAt = quote.created_at ? new Date(quote.created_at) : new Date();
      const validAt = quote.valid_until ? new Date(quote.valid_until) : new Date();
      const quoteDate = Number.isNaN(createdAt.getTime())
        ? new Date().toLocaleDateString('es-MX')
        : createdAt.toLocaleDateString('es-MX');
      const validUntil = Number.isNaN(validAt.getTime())
        ? quoteDate
        : validAt.toLocaleDateString('es-MX');
      const folioRaw = String(quote.id || 'cotizacion');
      const folio = (folioRaw.includes('-') ? folioRaw.split('-').pop() : folioRaw).toUpperCase();

      doc
        .fillColor(GOLD)
        .font('Helvetica-Bold')
        .fontSize(15)
        .text('COTIZACIÓN', 360, headerStartY + 2, { width: 195, align: 'right' });
      doc
        .fillColor(GRAY)
        .font('Helvetica')
        .fontSize(8.5)
        .text(`Folio: C-${folio}`, 360, headerStartY + 21, { width: 195, align: 'right' })
        .text(`Fecha: ${quoteDate}  ·  Válida hasta: ${validUntil}`, 360, headerStartY + 33, { width: 195, align: 'right' });

      const lineY = Math.max(headerStartY + 56, doc.y + 10);
      doc.moveTo(40, lineY).lineTo(555, lineY).strokeColor('#e5e7eb').lineWidth(1).stroke();
      doc.y = lineY + 14;
    },

    title: async () => {
      // Ya renderizado en la columna derecha del encabezado para ahorrar espacio vertical y dar diseño limpio.
    },

    client: async () => {
      const boxX = 40;
      const boxW = 515;
      const boxY = doc.y;
      const boxH = 58;
      doc.save();
      doc.roundedRect(boxX, boxY, boxW, boxH, 8).fillAndStroke('#f8f9fb', '#e5e7eb');
      doc.restore();

      doc.fillColor(GOLD).font('Helvetica-Bold').fontSize(8.5).text('DATOS DEL CLIENTE', boxX + 14, boxY + 10);
      doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(10.5).text(deal.contact_name || 'N/A', boxX + 14, boxY + 24, { width: 250 });

      const contactParts = [
        deal.contact_phone || deal.contact_whatsapp ? `Tel: ${deal.contact_phone || deal.contact_whatsapp}` : null,
        deal.contact_email ? `Email: ${deal.contact_email}` : null,
      ].filter(Boolean).join('   ·   ');
      doc.fillColor(GRAY).font('Helvetica').fontSize(8.5).text(contactParts || 'Sin datos de contacto', boxX + 14, boxY + 40, { width: boxW - 28 });

      doc.y = boxY + boxH + 14;
    },

    auto: async () => {
      if (isGestor) return;

      doc.fillColor(GOLD).font('Helvetica-Bold').fontSize(11).text('VEHÍCULO COTIZADO');
      doc.rect(doc.x, doc.y + 3, 515, 1).fill(GOLD);
      doc.moveDown(0.7);

      doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(10).text(deal.title);
      doc.font('Helvetica').moveDown(0.7);
    },

    tramite: async () => {
      if (!isGestor) return;

      const boxX = 40;
      const boxW = 515;
      const boxY = doc.y;

      let svcImgBuf = null;
      try {
        svcImgBuf = await resolveServiceImageBuffer(deal, quote, orgUser);
      } catch {
        svcImgBuf = null;
      }

      const tramites = parseTramites(quote, deal);
      const tramiteLines = tramites.length ? tramites : [{ label: deal.title || 'Trámite vehicular', quantity: 1 }];
      const hasImg = !!svcImgBuf;
      const extraRows = Math.max(0, tramiteLines.length - 1);
      const boxH = (hasImg ? 56 : 48) + extraRows * 16;

      doc.save();
      doc.roundedRect(boxX, boxY, boxW, boxH, 8).fillAndStroke('#ffffff', '#e5e7eb');
      doc.rect(boxX, boxY, 4, boxH).fill(GOLD);
      doc.restore();

      let textX = boxX + 16;
      if (hasImg) {
        try {
          drawRoundedImageCover(doc, svcImgBuf, boxX + 12, boxY + 8, 56, 40, 6);
          textX = boxX + 78;
        } catch {
          // Si falla la decodificación de la imagen, continúa sin romper el PDF
        }
      }

      const heading = tramiteLines.length > 1 ? 'TRÁMITES COTIZADOS' : 'TRÁMITE COTIZADO';
      doc.fillColor(GOLD).font('Helvetica-Bold').fontSize(8).text(heading, textX, boxY + 11);
      let lineY = boxY + 23;
      const textW = boxW - (textX - boxX) - 14;
      for (const tramite of tramiteLines) {
        const qty = Math.max(1, Number(tramite.quantity) || 1);
        const label = qty > 1 ? `${tramite.label}  × ${qty}` : tramite.label;
        doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(tramiteLines.length > 1 ? 11 : 12).text(label, textX, lineY, {
          width: textW,
        });
        lineY += 16;
      }

      doc.font('Helvetica');
      doc.y = boxY + boxH + 12;
    },

    includes: async () => {
      if (!isGestor) return;
      renderChecklistBlock(doc, 'QUÉ INCLUYE', parseChecklistForPdf(quote.includes_list), GOLD, BLACK);
    },

    requirements: async () => {
      if (!isGestor) return;
      renderChecklistBlock(doc, 'REQUISITOS', parseChecklistForPdf(quote.requirements_list), GOLD, BLACK);
    },

    bonus: async () => {
      if (!isGestor) return;
      renderChecklistBlock(doc, 'BONUS', parseChecklistForPdf(quote.bonus_list), GOLD, BLACK);
    },

    total: async () => {
      if (!isGestor) return;

      const lines = parseAmountLines(quote, deal);
      const total = sumAmountLines(lines);

      if (doc.y > 640) doc.addPage();
      const boxX = 40;
      const boxW = 515;
      const startY = doc.y + 4;
      const linesH = lines.length * 20;
      const boxH = 32 + linesH + 40;

      doc.save();
      doc.roundedRect(boxX, startY, boxW, boxH, 8).fillAndStroke('#f8f9fb', '#e5e7eb');
      doc.restore();

      doc.fillColor(GOLD).font('Helvetica-Bold').fontSize(9).text('RESUMEN DE INVERSIÓN', boxX + 16, startY + 12);

      let rowY = startY + 30;
      for (const line of lines) {
        const displayValue = line.op === 'subtract'
          ? `-$${Number(line.amount || 0).toLocaleString('es-MX', { minimumFractionDigits: 2 })} MXN`
          : formatMoney(line.amount);
        doc.fillColor(GRAY).font('Helvetica').fontSize(9.5).text(formatAmountLineLabel(line), boxX + 16, rowY, { width: 320 });
        doc.fillColor(BLACK).font('Helvetica').fontSize(9.5).text(displayValue, boxX + 340, rowY, { width: 159, align: 'right' });
        rowY += 20;
      }

      const totalBarY = rowY + 6;
      doc.save();
      doc.roundedRect(boxX + 10, totalBarY, boxW - 20, 30, 6).fill(BLACK);
      doc.restore();

      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(11).text('COSTO TOTAL', boxX + 22, totalBarY + 9);
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(13).text(formatMoney(total), boxX + 300, totalBarY + 8, { width: 193, align: 'right' });

      doc.font('Helvetica');
      doc.y = startY + boxH + 14;
    },

    financial: async () => {
      if (isGestor) return;

      doc.fillColor(GOLD).fontSize(12).text('DESGLOSE FINANCIERO');
      doc.rect(doc.x, doc.y + 5, 500, 1).fill(GOLD);
      doc.moveDown(1.5);

      const drawRow = (label, value, isTotal = false) => {
        doc.fillColor(isTotal ? BLACK : GRAY)
           .fontSize(isTotal ? 12 : 10)
           .text(label, 50, doc.y, { continued: false });
        doc.text(formatMoney(value), 350, doc.y - (isTotal ? 14 : 12), { width: 150, align: 'right' });
        doc.moveDown(0.5);
      };

      drawRow('Precio del Vehículo:', deal.estimated_value);
      
      if (deal.trade_in_value > 0) {
        drawRow('Auto a cuenta (Toma):', `-${deal.trade_in_value}`);
      }
      
      if (deal.down_payment > 0) {
        drawRow('Enganche:', `-${deal.down_payment}`);
      }

      const montoAFinanciar = Number(deal.estimated_value) - Number(deal.trade_in_value || 0) - Number(deal.down_payment || 0);

      doc.moveDown(0.5);
      doc.moveTo(50, doc.y).lineTo(550, doc.y).strokeColor(GRAY).lineWidth(0.5).stroke();
      doc.moveDown(1);
      
      drawRow('Monto a Financiar:', montoAFinanciar, true);

      if (deal.term_months > 0) {
        doc.moveDown(0.5);
        doc.fillColor(GREEN).fontSize(11).text(`Plazo Estimado: ${deal.term_months} meses`, 50, doc.y);
      }
      doc.moveDown(2);
    },

    items: async () => {
      let items = [];
      try { items = typeof quote.items === 'string' ? JSON.parse(quote.items) : quote.items; } catch(e){}
      
      if (items && items.length > 0) {
        doc.fillColor(GOLD).fontSize(12).text(isGestor ? 'CONCEPTOS / SERVICIOS' : 'EXTRAS / ACCESORIOS', 50, doc.y);
        doc.rect(50, doc.y + 5, 500, 1).fill(GOLD);
        doc.moveDown(1.5);
        
        for (let item of items) {
          doc.fillColor(GRAY).fontSize(10).text(item.description, 50, doc.y, { continued: false });
          doc.text(formatMoney(item.price), 350, doc.y - 12, { width: 150, align: 'right' });
          doc.moveDown(0.5);
        }
        doc.moveDown(2);
      }
    },

    footer: async () => {
      const y = Math.max(doc.y + 8, 765);
      if (y > 790) return;
      doc.moveTo(40, y - 6).lineTo(555, y - 6).strokeColor('#e5e7eb').lineWidth(0.75).stroke();
      doc.font('Helvetica').fontSize(7.5).fillColor(GRAY).text(
        footerText,
        40,
        y,
        { align: 'center', width: 515 },
      );
    }
  };

  // Render blocks in user-defined order
  for (const blockName of layout) {
    if (blocks[blockName]) {
      await blocks[blockName]();
    }
  }

  // Finalize PDF file
  doc.end();
}
