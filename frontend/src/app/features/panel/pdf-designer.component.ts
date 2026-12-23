import { Component, OnInit, signal, inject, computed } from '@angular/core';
import { CdkDragDrop, moveItemInArray, DragDropModule } from '@angular/cdk/drag-drop';
import { FormsModule } from '@angular/forms';
import { CommonModule, DecimalPipe } from '@angular/common';
import { AuthService } from '../../core/auth.service';
import { CrmService, UploadService } from '../../core/api.service';
import { ColorPickerComponent } from '../../shared/color-picker.component';
import { TVM_LOGO_URL } from '../../shared/brand.constants';
import { ImageCropperModalComponent, CropResult } from '../../shared/image-cropper-modal.component';
import { GESTOR_LOGO_ASPECT } from '../../shared/gestor-media.constants';
import {
  DEFAULT_QUOTE_BONUS,
  DEFAULT_QUOTE_INCLUDES,
  DEFAULT_QUOTE_REQUIREMENTS,
  QuoteCheckItem,
  checklistFromTexts,
  checklistToPayload,
  nextChecklistId,
  resetChecklistSeq,
} from '../../shared/quote-checklist.utils';
import {
  QUOTE_AMOUNT_PRESETS,
  QuoteAmountLine,
  QuoteAmountOp,
  amountLinesToItems,
  createAmountLine,
  createQuoteTramite,
  lineSubtotal,
  quoteGrandTotal,
  quoteTitleFromTramites,
  QuoteTramiteLine,
  syncAmountLine,
  syncQuoteTramite,
  tramitesToItems,
} from '../../shared/quote-amount.utils';

export interface PdfBlockDef {
  id: string;
  name: string;
}

const CONCESIONARIA_BLOCKS: PdfBlockDef[] = [
  { id: 'header', name: 'Encabezado y Logo' },
  { id: 'title', name: 'Título de la Cotización' },
  { id: 'client', name: 'Datos del Cliente' },
  { id: 'auto', name: 'Vehículo cotizado' },
  { id: 'financial', name: 'Desglose financiero' },
  { id: 'items', name: 'Extras / Accesorios' },
  { id: 'footer', name: 'Pie de Página' },
];

const GESTOR_BLOCKS: PdfBlockDef[] = [
  { id: 'header', name: 'Encabezado y Logo' },
  { id: 'title', name: 'Título de la Cotización' },
  { id: 'client', name: 'Datos del Cliente' },
  { id: 'tramite', name: 'Trámite' },
  { id: 'includes', name: 'Qué incluye' },
  { id: 'requirements', name: 'Requisitos' },
  { id: 'bonus', name: 'Bonus' },
  { id: 'total', name: 'Costo Total' },
  { id: 'footer', name: 'Pie de Página' },
];

const CONCESIONARIA_DEFAULT_FOOTER =
  'Esta cotización es de carácter informativo y está sujeta a cambios sin previo aviso. Los cálculos de financiamiento pueden variar dependiendo del historial crediticio del solicitante.';

const GESTOR_DEFAULT_FOOTER =
  'Esta cotización es de carácter informativo y está sujeta a cambios sin previo aviso. El servicio puede variar según requisitos adicionales del trámite.';

function blocksForRole(role?: string): PdfBlockDef[] {
  return role === 'gestor' ? [...GESTOR_BLOCKS] : [...CONCESIONARIA_BLOCKS];
}

function defaultFooterForRole(role?: string): string {
  return role === 'gestor' ? GESTOR_DEFAULT_FOOTER : CONCESIONARIA_DEFAULT_FOOTER;
}

function normalizeLayout(layout: string[], role?: string): string[] {
  const catalog = blocksForRole(role);
  const allowed = new Set(catalog.map(b => b.id));
  const legacyGestorSkip = new Set(['items', 'financial', 'auto']);
  const filtered = layout.filter((id) => {
    if (role === 'gestor' && legacyGestorSkip.has(id)) return false;
    return allowed.has(id) && !(role === 'gestor' && id === 'auto');
  });
  for (const block of catalog) {
    if (!filtered.includes(block.id)) filtered.push(block.id);
  }
  if (role === 'gestor') {
    const totalIdx = filtered.indexOf('total');
    const footerIdx = filtered.indexOf('footer');
    if (totalIdx >= 0 && footerIdx >= 0 && totalIdx > footerIdx) {
      filtered.splice(totalIdx, 1);
      filtered.splice(footerIdx, 0, 'total');
    }
  }
  return filtered;
}

@Component({
  selector: 'app-pdf-designer',
  standalone: true,
  imports: [DragDropModule, FormsModule, CommonModule, DecimalPipe, ColorPickerComponent, ImageCropperModalComponent],
  templateUrl: './pdf-designer.component.html',
  styleUrl: './pdf-designer.component.css'
})
export class PdfDesignerComponent implements OnInit {
  auth = inject(AuthService);
  uploadService = inject(UploadService);
  crm = inject(CrmService);

  readonly tvmLogoUrl = TVM_LOGO_URL;

  mode = signal<'crear' | 'diseno'>('crear');
  isGestor = computed(() => this.auth.user()?.role === 'gestor');

  blocks = signal<PdfBlockDef[]>([...CONCESIONARIA_BLOCKS]);
  primaryColor = signal('#c8a94a');
  footerText = signal(CONCESIONARIA_DEFAULT_FOOTER);
  pdfLogoUrl = signal<string | null>(null);
  pdfLogoCropFile = signal<File | null>(null);
  readonly pdfLogoAspect = GESTOR_LOGO_ASPECT;
  readonly pdfLogoOutputMax = 512;
  isSaving = signal(false);
  isUploadingLogo = signal(false);
  isDownloading = signal(false);
  message = signal('');

  // Cotización ad-hoc (sin cliente registrado)
  draftClientName = signal('');
  draftClientPhone = signal('');
  draftClientEmail = signal('');
  draftTitle = signal('');
  draftServiceImageUrl = signal('');
  isUploadingDraftImage = signal(false);
  draftTotal = signal<number | null>(null);
  draftValidDays = signal(7);
  draftDownPayment = signal<number | null>(null);
  draftTermMonths = signal<number | null>(null);
  draftIncludes = signal<QuoteCheckItem[]>(checklistFromTexts(DEFAULT_QUOTE_INCLUDES));
  draftRequirements = signal<QuoteCheckItem[]>(checklistFromTexts(DEFAULT_QUOTE_REQUIREMENTS));
  draftBonus = signal<QuoteCheckItem[]>(checklistFromTexts(DEFAULT_QUOTE_BONUS));
  draftTramites = signal<QuoteTramiteLine[]>([createQuoteTramite('', 4500, 1)]);
  draftAmountLines = signal<QuoteAmountLine[]>([]);
  /** Fuerza refresco de preview al editar texto/monto con ngModel. */
  draftTick = signal(0);
  readonly amountPresets = QUOTE_AMOUNT_PRESETS;

  touchDraft() {
    this.draftTick.update((n) => n + 1);
  }

  previewLogoUrl = computed(() => {
    return this.pdfLogoUrl()
      || this.auth.user()?.logo_url
      || TVM_LOGO_URL;
  });

  previewLogoSource = computed((): 'pdf' | 'profile' | 'tvm' => {
    if (this.pdfLogoUrl()) return 'pdf';
    if (this.auth.user()?.logo_url) return 'profile';
    return 'tvm';
  });

  previewClientName = computed(() => this.draftClientName().trim() || 'Juan Pérez');
  previewClientPhone = computed(() => this.draftClientPhone().trim() || '555-123-4567');
  previewClientEmail = computed(() => this.draftClientEmail().trim() || 'juan@ejemplo.com');
  previewTitle = computed(() => {
    this.draftTick();
    if (this.isGestor()) {
      return quoteTitleFromTramites(this.draftTramites(), 'Cambio de propietario — Morelos');
    }
    return this.draftTitle().trim() || 'Volkswagen Jetta 2024 - Comfortline';
  });
  previewTramites = computed(() => {
    this.draftTick();
    const lines = this.draftTramites().filter((t) => String(t.name || '').trim());
    return lines.length ? lines : [createQuoteTramite('Cambio de propietario — Morelos', this.previewTotal(), 1)];
  });
  previewTotal = computed(() => {
    this.draftTick();
    if (this.isGestor()) {
      const fromLines = quoteGrandTotal(this.draftTramites(), this.draftAmountLines());
      if (fromLines > 0) return fromLines;
      return 4500;
    }
    const n = Number(this.draftTotal());
    return Number.isFinite(n) && n >= 0 ? n : 350000;
  });
  previewAmountLines = computed(() => {
    this.draftTick();
    return this.draftAmountLines().filter((l) => String(l.label || '').trim());
  });
  previewDownPayment = computed(() => {
    const n = Number(this.draftDownPayment());
    return Number.isFinite(n) && n > 0 ? n : 0;
  });
  previewTermMonths = computed(() => {
    const n = Number(this.draftTermMonths());
    return Number.isFinite(n) && n > 0 ? n : 0;
  });
  previewFinanceAmount = computed(() =>
    Math.max(0, this.previewTotal() - this.previewDownPayment()),
  );
  previewIncludes = computed(() => {
    this.draftTick();
    const lines = this.draftIncludes().filter((i) => i.checked && i.text.trim()).map((i) => i.text.trim());
    return lines.length ? lines : DEFAULT_QUOTE_INCLUDES.slice(0, 5);
  });
  previewRequirements = computed(() => {
    this.draftTick();
    const lines = this.draftRequirements().filter((i) => i.checked && i.text.trim()).map((i) => i.text.trim());
    return lines.length ? lines : DEFAULT_QUOTE_REQUIREMENTS.slice(0, 4);
  });
  previewBonus = computed(() => {
    this.draftTick();
    const lines = this.draftBonus().filter((i) => i.checked && i.text.trim()).map((i) => i.text.trim());
    return lines.length ? lines : DEFAULT_QUOTE_BONUS;
  });
  previewFolio = computed(() => 'C-BORRADOR');
  previewDate = computed(() => new Date().toLocaleDateString('es-MX'));
  previewValidUntil = computed(() => {
    const d = new Date();
    d.setDate(d.getDate() + (Number(this.draftValidDays()) || 7));
    return d.toLocaleDateString('es-MX');
  });

  ngOnInit() {
    this.loadSettings();
    this.loadQuoteTemplates();
  }

  loadSettings() {
    const user = this.auth.user();
    if (!user) return;

    const catalog = blocksForRole(user.role);
    this.blocks.set([...catalog]);

    if (user.pdf_settings) {
      if (user.pdf_settings.primaryColor) {
        this.primaryColor.set(user.pdf_settings.primaryColor);
      }
      if (user.pdf_settings.footerText) {
        this.footerText.set(user.pdf_settings.footerText);
      } else {
        this.footerText.set(defaultFooterForRole(user.role));
      }
      if (user.pdf_settings.logoUrl) {
        this.pdfLogoUrl.set(user.pdf_settings.logoUrl);
      }
      if (user.pdf_settings.layout && Array.isArray(user.pdf_settings.layout)) {
        const layoutIds = normalizeLayout(user.pdf_settings.layout, user.role);
        const ordered = layoutIds
          .map(id => catalog.find(b => b.id === id))
          .filter((block): block is PdfBlockDef => !!block);
        this.blocks.set(ordered);
      }
    } else {
      this.footerText.set(defaultFooterForRole(user.role));
    }
  }

  loadQuoteTemplates() {
    this.crm.getQuoteTemplates().subscribe({
      next: (tpl) => {
        resetChecklistSeq();
        if (tpl.includes?.length) this.draftIncludes.set(checklistFromTexts(tpl.includes));
        if (tpl.requirements?.length) this.draftRequirements.set(checklistFromTexts(tpl.requirements));
        if (tpl.bonus?.length) this.draftBonus.set(checklistFromTexts(tpl.bonus));
        this.touchDraft();
      },
      error: () => { /* se quedan los defaults */ },
    });
  }

  addDraftChecklistItem(section: 'includes' | 'requirements' | 'bonus') {
    const item: QuoteCheckItem = { id: nextChecklistId(section), text: '', checked: true };
    if (section === 'includes') this.draftIncludes.update((list) => [...list, item]);
    if (section === 'requirements') this.draftRequirements.update((list) => [...list, item]);
    if (section === 'bonus') this.draftBonus.update((list) => [...list, item]);
    this.touchDraft();
  }

  dropDraftChecklist(section: 'includes' | 'requirements' | 'bonus', event: CdkDragDrop<QuoteCheckItem[]>) {
    if (event.previousIndex === event.currentIndex) return;
    const apply = (list: QuoteCheckItem[]) => {
      const next = [...list];
      moveItemInArray(next, event.previousIndex, event.currentIndex);
      return next;
    };
    if (section === 'includes') this.draftIncludes.update(apply);
    if (section === 'requirements') this.draftRequirements.update(apply);
    if (section === 'bonus') this.draftBonus.update(apply);
    this.touchDraft();
  }

  addAmountLine(preset?: { label: string; op: QuoteAmountOp }) {
    const label = preset?.label === 'Otro' ? '' : (preset?.label || 'Servicio');
    const op = preset?.op || 'add';
    this.draftAmountLines.update((list) => [...list, createAmountLine(label, 0, op, 1)]);
    this.touchDraft();
  }

  onAmountLineChange(line: QuoteAmountLine) {
    syncAmountLine(line);
    this.touchDraft();
  }

  lineSubtotal(line: QuoteAmountLine): number {
    return lineSubtotal(line);
  }

  removeAmountLine(id: string) {
    this.draftAmountLines.update((list) => list.filter((l) => l.id !== id));
    this.touchDraft();
  }

  addTramite() {
    this.draftTramites.update((list) => [...list, createQuoteTramite('', 0, 1)]);
    this.touchDraft();
  }

  removeTramite(id: string) {
    if (this.draftTramites().length <= 1) return;
    this.draftTramites.update((list) => list.filter((t) => t.id !== id));
    this.touchDraft();
  }

  onTramiteChange(tramite: QuoteTramiteLine) {
    syncQuoteTramite(tramite);
    this.touchDraft();
  }

  tramiteSubtotal(tramite: QuoteTramiteLine): number {
    const qty = Math.max(1, Math.round(Number(tramite.quantity) || 1));
    const unit = Math.abs(Number(tramite.unitPrice) || 0);
    return Math.round(qty * unit * 100) / 100;
  }

  draftAmountTotal(): number {
    return quoteGrandTotal(this.draftTramites(), this.draftAmountLines());
  }

  drop(event: CdkDragDrop<PdfBlockDef[]>) {
    const currentBlocks = [...this.blocks()];
    moveItemInArray(currentBlocks, event.previousIndex, event.currentIndex);
    this.blocks.set(currentBlocks);
  }

  onDraftImageSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      this.message.set('Selecciona una imagen (JPG, PNG o WebP).');
      setTimeout(() => this.message.set(''), 3000);
      return;
    }
    this.isUploadingDraftImage.set(true);
    this.uploadService.uploadFile(file).subscribe({
      next: (res) => {
        this.draftServiceImageUrl.set(res.url);
        this.isUploadingDraftImage.set(false);
      },
      error: (err) => {
        this.isUploadingDraftImage.set(false);
        this.message.set(err?.error?.error || 'No se pudo subir la foto.');
        setTimeout(() => this.message.set(''), 4000);
      },
    });
  }

  onPdfLogoSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      this.message.set('Selecciona una imagen (JPG, PNG o WebP).');
      setTimeout(() => this.message.set(''), 3000);
      return;
    }
    this.pdfLogoCropFile.set(file);
  }

  onPdfLogoCropConfirmed(result: CropResult) {
    const file = new File([result.blob], 'pdf-logo.jpg', { type: 'image/jpeg' });
    this.pdfLogoCropFile.set(null);
    this.isUploadingLogo.set(true);
    this.uploadService.uploadFile(file).subscribe({
      next: res => {
        this.pdfLogoUrl.set(res.url);
        this.isUploadingLogo.set(false);
        this.save();
      },
      error: err => {
        this.isUploadingLogo.set(false);
        this.message.set(err?.error?.error || 'Error al subir el logo.');
        setTimeout(() => this.message.set(''), 4000);
      },
    });
  }

  onPdfLogoCropCancelled() {
    this.pdfLogoCropFile.set(null);
  }

  clearPdfLogo() {
    this.pdfLogoUrl.set(null);
    this.save();
  }

  save() {
    this.isSaving.set(true);
    const role = this.auth.user()?.role;
    const layout = normalizeLayout(this.blocks().map(b => b.id), role);

    this.auth.updateMe({
      pdf_settings: {
        layout,
        primaryColor: this.primaryColor(),
        footerText: this.footerText(),
        logoUrl: this.pdfLogoUrl(),
      }
    }).subscribe({
      next: () => {
        this.isSaving.set(false);
        this.message.set('Plantilla guardada correctamente');
        setTimeout(() => this.message.set(''), 3000);
      },
      error: () => {
        this.isSaving.set(false);
        this.message.set('Error al guardar la plantilla');
      }
    });
  }

  downloadAdhocPdf() {
    const clientName = this.draftClientName().trim();
    const title = this.isGestor()
      ? quoteTitleFromTramites(this.draftTramites())
      : this.draftTitle().trim();
    const total = this.isGestor()
      ? this.draftAmountTotal()
      : Number(this.draftTotal());

    if (!clientName) {
      this.message.set('Escribe el nombre del cliente para descargar.');
      this.mode.set('crear');
      return;
    }
    if (!title) {
      this.message.set(this.isGestor() ? 'Escribe al menos un trámite.' : 'Escribe el vehículo.');
      this.mode.set('crear');
      return;
    }
    if (!Number.isFinite(total) || total < 0) {
      this.message.set('Indica un monto válido.');
      this.mode.set('crear');
      return;
    }

    const includes = checklistToPayload(this.draftIncludes());
    const requirements = checklistToPayload(this.draftRequirements());
    const bonus = checklistToPayload(this.draftBonus());
    const items = this.isGestor()
      ? [...tramitesToItems(this.draftTramites()), ...amountLinesToItems(this.draftAmountLines())]
      : undefined;

    this.isDownloading.set(true);
    this.message.set('');
    this.crm.downloadAdhocQuotePdf({
      clientName,
      clientPhone: this.draftClientPhone().trim() || undefined,
      clientEmail: this.draftClientEmail().trim() || undefined,
      title,
      total,
      validDays: Number(this.draftValidDays()) || 7,
      serviceImageUrl: this.draftServiceImageUrl() || null,
      includes: this.isGestor() ? includes : undefined,
      requirements: this.isGestor() ? requirements : undefined,
      bonus: this.isGestor() ? bonus : undefined,
      items,
      downPayment: !this.isGestor() ? (Number(this.draftDownPayment()) || 0) : undefined,
      termMonths: !this.isGestor() ? (Number(this.draftTermMonths()) || 0) : undefined,
    }).subscribe({
      next: (blob) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `cotizacion-${clientName.replace(/\s+/g, '-').slice(0, 24)}.pdf`;
        a.click();
        URL.revokeObjectURL(url);
        this.isDownloading.set(false);
        this.message.set('PDF descargado. Ya lo puedes enviar por WhatsApp o correo.');
        setTimeout(() => this.message.set(''), 4000);
      },
      error: async (err) => {
        this.isDownloading.set(false);
        let msg = 'No se pudo generar el PDF';
        try {
          const text = await err?.error?.text?.();
          if (text) {
            const parsed = JSON.parse(text);
            if (parsed?.error) msg = parsed.error;
          }
        } catch { /* ignore */ }
        this.message.set(msg);
      },
    });
  }
}
