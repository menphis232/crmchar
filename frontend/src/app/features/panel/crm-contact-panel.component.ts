import { Component, input, output, signal, effect, computed, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DatePipe } from '@angular/common';
import { DateOnlyMxPipe } from '../../shared/date-only-mx.pipe';
import { MxDateInputComponent } from '../../shared/mx-date-input.component';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { LucideCheck, LucideChevronDown, LucideChevronRight, LucideCircle, LucideCircleCheck, LucideDownload, LucideEye, LucideMail, LucidePencil, LucidePhone, LucidePlus, LucideSave, LucideTag, LucideTrash2, LucideUpload, LucideX } from '@lucide/angular';
import { CrmService, UploadService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { ToastService } from '../../core/toast.service';
import { CrmContact360, CrmContactVehicle, CrmContactVehicleDocument, PeritoAssignOption } from '../../models';
import { MEXICO_STATES } from '../../shared/mexico-states';
import { ENGOMADO_COLORS, engomadoLabel } from '../../shared/engomado-colors';
import { environment } from '../../../environments/environment';
import { VehicleMmySelectComponent } from '../../shared/vehicle-mmy-select.component';
import { formatVehicleLabel, VehicleKind } from '../../shared/mexico-vehicle-catalog';

@Component({
  selector: 'app-crm-contact-panel',
  standalone: true,
  imports: [FormsModule, DatePipe, DateOnlyMxPipe, MxDateInputComponent, VehicleMmySelectComponent, LucideX, LucideMail, LucidePhone, LucideCircleCheck, LucideCircle, LucidePlus, LucideSave, LucideTrash2, LucideUpload, LucideEye, LucideTag, LucideDownload, LucidePencil, LucideCheck, LucideChevronDown, LucideChevronRight],
  templateUrl: './crm-contact-panel.component.html',
  styleUrls: ['./panel-dashboard.css'],
  styles: [`
    :host {
      display: block;
      width: 100%;
      min-width: 0;
      --mon-primary: #0073ea;
      --brand-black: #323338;
      --brand-white: #ffffff;
      --surface: #ffffff;
      --muted: #676879;
      --gold: #0073ea;
      color-scheme: light;
      font-family: 'Figtree', system-ui, sans-serif;
      color: #323338;
    }
    .deal-page {
      display: block;
      width: 100%;
      max-width: 960px;
      margin: 0 auto;
      padding: 0 0 48px;
      box-sizing: border-box;
    }
    .deal-page-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin: 0 0 12px;
    }
    .deal-back-btn {
      border: none;
      background: transparent;
      color: #0073ea;
      font-family: 'Figtree', system-ui, sans-serif;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      padding: 6px 0;
    }
    .deal-back-btn:hover { text-decoration: underline; }
    .contact-loading {
      margin: 24px 0;
      color: #676879;
      font-size: 14px;
    }
    .deal-panel {
      position: static !important;
      width: 100% !important;
      max-width: 100% !important;
      height: auto !important;
      background: transparent !important;
      border: none !important;
      box-shadow: none !important;
      color: #323338 !important;
      overflow: visible !important;
      display: block !important;
      animation: none !important;
      padding: 0 !important;
    }
    .deal-panel-header {
      background: #fff !important;
      border: 1px solid #e6e9ef !important;
      border-radius: 12px !important;
      color: #323338 !important;
    }
    .deal-panel-eyebrow {
      color: #676879 !important;
      margin: 0 0 4px;
    }
    .deal-panel-header h3 { color: #323338 !important; }
    .deal-panel-body {
      background: transparent !important;
      color: #323338 !important;
      overflow: visible !important;
      padding: 8px 0 0 !important;
    }
    .deal-section {
      background: #fff !important;
      border: 1px solid #e6e9ef !important;
      border-radius: 12px !important;
      padding: 16px 18px !important;
      margin-bottom: 12px !important;
    }
    .deal-section h4 {
      color: #676879 !important;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      font-size: 11px !important;
    }
    .card-desc { color: #676879 !important; }
    .contact-form-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    @media (max-width: 640px) { .contact-form-grid { grid-template-columns: 1fr; } }
    .contact-form-grid .full { grid-column: 1 / -1; }
    .contact-form-grid label {
      display: block;
      font-size: 11px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      margin-bottom: 4px;
      color: #676879;
    }
    .contact-form-grid input,
    .contact-form-grid select,
    .contact-form-grid textarea {
      width: 100%;
      box-sizing: border-box;
      background: #fff;
      border: 1px solid #c5c7d0;
      border-radius: 8px;
      color: #323338;
      padding: 8px 10px;
    }
    .vehicle-card {
      border: 1px solid #e6e9ef;
      border-radius: 12px;
      padding: 12px;
      margin-bottom: 10px;
      background: #f7f8fa;
    }
    .vehicle-card-top {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 8px;
      margin-bottom: 0;
    }
    .vehicle-card.is-open .vehicle-card-top { margin-bottom: 10px; }
    .vehicle-card-head {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      flex: 1;
      min-width: 0;
      cursor: pointer;
      border: 0;
      background: transparent;
      padding: 0;
      text-align: left;
      color: inherit;
      font: inherit;
    }
    .vehicle-card-chevron { flex-shrink: 0; color: #676879; margin-top: 2px; }
    .vehicle-card-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      flex-shrink: 0;
      align-items: center;
    }
    .vehicle-doc-count {
      font-size: 11px;
      color: #676879;
      margin: 4px 0 0;
    }
    .vehicle-plate {
      font-weight: 700;
      letter-spacing: 0.06em;
      color: #0073ea;
    }
    .vehicle-mmy {
      margin: 0;
      font-size: 13px;
      color: #676879;
    }
    .verification-badge {
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 999px;
      border: 1px solid #c5c7d0;
      background: #fff;
    }
    .verification-badge.due { border-color: #fdab3d; color: #c87d0c; }
    .verification-badge.soon { border-color: #0073ea; color: #0073ea; }
    .verification-badge.overdue { border-color: #e2445c; color: #e2445c; }
    .vehicle-form-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    @media (max-width: 640px) { .vehicle-form-grid { grid-template-columns: 1fr; } }
    .vehicle-form-grid .full { grid-column: 1 / -1; }
    .vehicle-form-grid input,
    .vehicle-form-grid select,
    .vehicle-form-grid textarea {
      width: 100%;
      box-sizing: border-box;
      background: #fff;
      border: 1px solid #c5c7d0;
      border-radius: 8px;
      color: #323338;
      padding: 8px 10px;
    }
    .engomado-dot {
      display: inline-block;
      width: 10px;
      height: 10px;
      border-radius: 50%;
      margin-right: 6px;
      vertical-align: middle;
      border: 1px solid rgba(0,0,0,0.15);
    }
    .engomado-dot.amarillo { background: #f5d547; }
    .engomado-dot.rosa { background: #e879a8; }
    .engomado-dot.rojo { background: #e74c3c; }
    .engomado-dot.verde { background: #27ae60; }
    .engomado-dot.azul { background: #3498db; }
    .contact-actions {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      margin-top: 14px;
      align-items: center;
    }
    .contact-actions .deal-outline-btn,
    .deal-panel .deal-outline-btn,
    button.deal-outline-btn {
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      gap: 8px !important;
      min-height: 40px !important;
      padding: 10px 16px !important;
      box-sizing: border-box !important;
      background: #fff !important;
      color: #323338 !important;
      -webkit-text-fill-color: #323338 !important;
      border: 1px solid #c5c7d0 !important;
      border-radius: 8px !important;
      font-family: 'Figtree', system-ui, sans-serif !important;
      font-size: 14px !important;
      font-weight: 600 !important;
      letter-spacing: 0 !important;
      text-transform: none !important;
      line-height: 1.2 !important;
      cursor: pointer !important;
      white-space: nowrap;
    }
    .contact-actions .deal-outline-btn:hover:not(:disabled),
    button.deal-outline-btn:hover:not(:disabled) {
      background: #f5f6f8 !important;
      border-color: #0073ea !important;
      color: #0073ea !important;
      -webkit-text-fill-color: #0073ea !important;
    }
    .contact-actions .deal-outline-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .contact-actions .btn-with-icon svg {
      flex-shrink: 0;
    }
    .vehicle-docs {
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px solid #e6e9ef;
    }
    .vehicle-docs h5 {
      margin: 0 0 8px;
      font-size: 11px;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: #676879;
    }
    .vehicle-doc-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: 8px 0;
      border-bottom: 1px solid #e6e9ef;
    }
    .vehicle-doc-row:last-child { border-bottom: none; }
    .vehicle-doc-name {
      flex: 1;
      min-width: 120px;
      font-size: 13px;
      color: #323338;
    }
    .vehicle-doc-label {
      font-size: 11px;
      color: #0073ea;
      display: block;
    }
    .vehicle-doc-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .vehicle-doc-actions button {
      font-size: 11px;
      padding: 4px 8px;
    }
    .vehicle-upload-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: flex-end;
      margin-top: 8px;
    }
    .vehicle-upload-row input[type="text"] {
      flex: 1;
      min-width: 140px;
    }
    .vehicle-label-edit {
      display: flex;
      gap: 6px;
      flex: 1;
      min-width: 180px;
    }
    .doc-preview-overlay {
      position: fixed;
      inset: 0;
      z-index: 1200;
      background: rgba(0,0,0,0.85);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      overscroll-behavior: contain;
    }
    .doc-preview-box {
      background: #111;
      border: 1px solid rgba(255,255,255,0.12);
      border-radius: 12px;
      max-width: 960px;
      width: 100%;
      height: min(90vh, 920px);
      max-height: 90vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      color: #fff;
    }
    .doc-preview-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 12px 16px;
      border-bottom: 1px solid rgba(255,255,255,0.08);
      flex-shrink: 0;
    }
    .doc-preview-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow: hidden;
      padding: 0;
      display: flex;
      flex-direction: column;
    }
    .doc-preview-frame {
      width: 100%;
      height: 100%;
      min-height: 0;
      flex: 1 1 auto;
      border: none;
      background: #fff;
    }
    .doc-preview-image {
      display: block;
      max-width: 100%;
      max-height: 100%;
      margin: auto;
      object-fit: contain;
      border-radius: 0;
    }
    .mon-access-overlay {
      position: fixed;
      inset: 0;
      z-index: 5000;
      background: rgba(50, 51, 56, 0.45);
      backdrop-filter: blur(4px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .mon-access-modal {
      position: relative;
      width: min(440px, 100%);
      background: #fff;
      border: 1px solid #e6e9ef;
      border-radius: 12px;
      padding: 28px 24px 22px;
      box-shadow: 0 16px 48px rgba(50, 51, 56, 0.18);
      color: #323338;
      font-family: 'Figtree', system-ui, sans-serif;
    }
    .mon-access-close {
      position: absolute;
      top: 14px;
      right: 14px;
    }
    .mon-access-eyebrow {
      margin: 0 0 6px;
      font-size: 10px;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      color: #9ca0ad;
    }
    .mon-access-title {
      margin: 0 0 8px;
      font-size: 22px;
      font-weight: 700;
      color: #323338;
    }
    .mon-access-desc {
      margin: 0 0 16px;
      font-size: 13px;
      line-height: 1.55;
      color: #676879;
    }
    .mon-access-creds {
      display: grid;
      gap: 10px;
      padding: 14px 16px;
      margin: 0 0 14px;
      background: #f7f8fa;
      border: 1px solid #e6e9ef;
      border-radius: 10px;
    }
    .mon-access-row { display: grid; gap: 2px; }
    .mon-access-label {
      font-size: 11px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #676879;
    }
    .mon-access-value { font-size: 16px; color: #323338; font-weight: 700; }
    .mon-access-value--mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      letter-spacing: 0.04em;
    }
    .mon-access-hint {
      margin: 0 0 16px;
      font-size: 12px;
      line-height: 1.5;
      color: #676879;
    }
    .mon-access-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      justify-content: flex-end;
    }
    .mon-access-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 40px;
      padding: 0 14px;
      border: 1px solid #c5c7d0;
      border-radius: 8px;
      background: #fff;
      color: #323338;
      font-family: 'Figtree', system-ui, sans-serif;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
    }
    .mon-access-btn:hover:not(:disabled) { border-color: #0073ea; color: #0073ea; }
    .mon-access-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .mon-access-btn--primary {
      background: #0073ea;
      border-color: #0073ea;
      color: #fff;
    }
    .mon-access-btn--primary:hover:not(:disabled) {
      background: #0060c2;
      border-color: #0060c2;
      color: #fff;
    }
    .field-expired label { color: #e2445c !important; font-weight: 700; }
    .field-expired input[type="date"],
    .field-expired .mx-date-text {
      border-color: #e2445c !important;
      color: #e2445c !important;
      -webkit-text-fill-color: #e2445c !important;
      background: rgba(226, 68, 92, 0.08) !important;
    }
    .expiry-alert {
      margin: 6px 0 0;
      font-size: 12px;
      font-weight: 600;
      color: #e2445c;
    }
  `],
})
export class CrmContactPanelComponent {
  private auth = inject(AuthService);

  contactId = input<string | null>(null);
  stageLabels = input<Record<string, string>>({});
  canImpersonate = input(false);

  closed = output<void>();
  openDeal = output<string>();
  updated = output<void>();
  createDeal = output<{
    name: string;
    email?: string;
    phone?: string;
    contactId?: string;
    vehicles?: Array<{ id: string; plate: string; make?: string | null; model?: string | null; year?: number | null }>;
  }>();

  data = signal<CrmContact360 | null>(null);
  loading = signal(false);
  isSaving = signal(false);
  isCreatingAccess = signal(false);
  isImpersonating = signal(false);
  isAssigningPerito = signal(false);
  peritoMembers = signal<PeritoAssignOption[]>([]);
  canAssignPerito = computed(() => {
    const u = this.auth.user();
    return u?.role === 'gestor' && !u?.parent_id;
  });
  peritoIdModel = '';
  clientAccessNotice = signal<{
    created: boolean;
    login: string;
    password?: string | null;
    emailed?: boolean;
    whatsappUrl?: string | null;
  } | null>(null);
  isAddingVehicle = signal(false);
  showAddVehicleForm = signal(false);
  /** Vehículos desplegados (colapsados por defecto). */
  expandedVehicleIds = signal<Record<string, true>>({});
  /** Vehículo en modo edición. */
  editingVehicleId = signal<string | null>(null);
  uploadingVehicleId = signal<string | null>(null);
  previewDoc = signal<CrmContactVehicleDocument | null>(null);
  /** Cache: recrear SafeResourceUrl en cada CD recarga el iframe y hace saltar la vista. */
  previewSafeUrl = signal<SafeResourceUrl | null>(null);
  labelingDocId = signal<string | null>(null);
  labelDraft = '';
  walletDocs = signal<any[]>([]);
  deletingWalletDocId = signal<string | null>(null);
  walletLoading = signal(false);
  uploadingWallet = signal(false);
  walletLabel = '';

  uploadLabelByVehicle: Record<string, string> = {};

  private uploadService = inject(UploadService);
  private sanitizer = inject(DomSanitizer);

  editName = '';
  editEmail = '';
  editPhone = '';
  editWhatsapp = '';
  editResidenceState = '';
  editNotes = '';

  private ensurePeritosLoaded() {
    if (!this.canAssignPerito() || this.peritoMembers().length) return;
    this.crmService.getPeritosForAssign().subscribe({
      next: (rows) => this.peritoMembers.set(rows || []),
      error: () => this.peritoMembers.set([]),
    });
  }

  newPlate = '';
  newCirculationCardName = '';
  newVehicleType: VehicleKind = 'auto';
  newMake = '';
  newModel = '';
  newYear: number | null = null;
  newVehicleState = '';
  newEngomado = '';
  newVehicleNotes = '';
  newInsuranceExpiry = '';
  newTenencia = '';
  newVerificationHologram = '';
  newNextVerificationDate = '';

  readonly mexicoStates = MEXICO_STATES;
  readonly engomadoColors = ENGOMADO_COLORS;
  readonly engomadoLabel = engomadoLabel;
  readonly formatVehicleLabel = formatVehicleLabel;
  readonly tenenciaOptions = [
    { value: 'si', label: 'Sí, pagada' },
    { value: 'no', label: 'No pagada' },
    { value: 'pendiente', label: 'Pendiente' },
  ];
  readonly hologramOptions = [
    { value: '00', label: '00' },
    { value: '0', label: '0' },
    { value: '1', label: '1' },
    { value: '2', label: '2' },
    { value: 'exento', label: 'Exento' },
  ];
  readonly currentYear = new Date().getFullYear();

  vehicleCount = computed(() => this.data()?.vehicles?.length ?? 0);

  isVehicleExpanded(vehicleId: string): boolean {
    return !!this.expandedVehicleIds()[vehicleId] || this.editingVehicleId() === vehicleId;
  }

  isEditingVehicle(vehicleId: string): boolean {
    return this.editingVehicleId() === vehicleId;
  }

  toggleVehicleExpanded(vehicleId: string) {
    if (this.editingVehicleId() === vehicleId) {
      this.editingVehicleId.set(null);
    }
    this.expandedVehicleIds.update((map) => {
      const next = { ...map };
      if (next[vehicleId]) delete next[vehicleId];
      else next[vehicleId] = true;
      return next;
    });
  }

  startEditVehicle(vehicleId: string) {
    this.editingVehicleId.set(vehicleId);
    this.expandedVehicleIds.update((map) => ({ ...map, [vehicleId]: true }));
  }

  doneEditVehicle() {
    this.editingVehicleId.set(null);
  }

  constructor(private crmService: CrmService, private toast: ToastService) {
    effect(() => {
      const id = this.contactId();
      this.showAddVehicleForm.set(false);
      this.expandedVehicleIds.set({});
      this.editingVehicleId.set(null);
      this.resetNewVehicleForm();
      if (id) this.load(id);
      else {
        this.data.set(null);
        this.loading.set(false);
      }
    });
  }

  private load(id: string, opts: { quiet?: boolean } = {}) {
    const quiet = !!opts.quiet && !!this.data();
    if (!quiet) {
      this.loading.set(true);
      this.data.set(null);
    }
    this.crmService.getContact(id).subscribe({
      next: (d) => {
        if (this.contactId() !== id) return;
        const payload = { ...d, vehicles: d.vehicles || [] };
        this.data.set(payload);
        if (!quiet) this.syncFormFromContact(payload);
        this.loading.set(false);
        if (!quiet) this.loadWallet(id);
      },
      error: () => {
        if (this.contactId() !== id) return;
        this.loading.set(false);
        if (quiet) {
          this.toast.error('No se pudo actualizar la ficha');
          return;
        }
        this.toast.error('No se pudo abrir la ficha del cliente');
        this.closed.emit();
      },
    });
  }

  private syncFormFromContact(d: CrmContact360) {
    this.editName = d.contact.name || '';
    this.editEmail = d.contact.email || '';
    this.editPhone = d.contact.phone || '';
    this.editWhatsapp = d.contact.whatsapp || '';
    this.editResidenceState = d.contact.residenceState || '';
    this.editNotes = d.contact.notes || '';
    this.peritoIdModel = d.contact.peritoId || '';
    this.ensurePeritosLoaded();
  }

  assignPerito(peritoId: string) {
    const id = this.contactId();
    const d = this.data();
    if (!id || !d || !this.canAssignPerito()) return;
    const pid = peritoId || null;
    if ((d.contact.peritoId || '') === (pid || '')) return;
    this.isAssigningPerito.set(true);
    this.crmService.updateContact(id, { peritoId: pid }).subscribe({
      next: (contact) => {
        this.isAssigningPerito.set(false);
        this.peritoIdModel = contact.peritoId || '';
        this.data.set({
          ...d,
          contact: { ...d.contact, ...contact },
        });
        this.toast.success(pid ? 'Perito asignado al cliente' : 'Perito quitado del cliente');
        this.load(id, { quiet: true });
        this.updated.emit();
      },
      error: (e) => {
        this.isAssigningPerito.set(false);
        this.peritoIdModel = d.contact.peritoId || '';
        this.toast.error(e.error?.error || 'Error al asignar perito');
      },
    });
  }

  saveContact() {
    const id = this.contactId();
    if (!id) return;
    this.isSaving.set(true);
    this.crmService.updateContact(id, {
      name: this.editName.trim(),
      email: this.editEmail.trim(),
      phone: this.editPhone.trim(),
      whatsapp: this.editWhatsapp.trim(),
      residenceState: this.editResidenceState || undefined,
      notes: this.editNotes.trim(),
    }).subscribe({
      next: () => {
        this.isSaving.set(false);
        this.toast.success('Cliente actualizado');
        this.load(id);
        this.updated.emit();
      },
      error: () => {
        this.isSaving.set(false);
        this.toast.error('Error al guardar el cliente');
      },
    });
  }

  createClientAccess(reset = false) {
    const id = this.contactId();
    if (!id) return;
    this.isCreatingAccess.set(true);
    this.crmService.createContactClientAccess(id, reset).subscribe({
      next: (access) => {
        this.isCreatingAccess.set(false);
        this.clientAccessNotice.set(access);
      },
      error: (e) => {
        this.isCreatingAccess.set(false);
        this.toast.error(e.error?.error || 'No se pudo crear el usuario');
      },
    });
  }

  enterClientPanel() {
    const id = this.contactId();
    if (!id || !this.canImpersonate() || this.isImpersonating()) return;
    this.isImpersonating.set(true);
    this.crmService.impersonateContact(id).subscribe({
      next: (res) => {
        this.isImpersonating.set(false);
        this.auth.startImpersonation(res.token, res.user);
      },
      error: (e) => {
        this.isImpersonating.set(false);
        this.toast.error(e.error?.error || 'No se pudo abrir el panel del cliente');
      },
    });
  }

  copyClientAccess() {
    const access = this.clientAccessNotice();
    if (!access) return;
    const lines = [`Usuario: ${access.login}`];
    if (access.password) lines.push(`Contraseña: ${access.password}`);
    lines.push('Portal: https://central.tramitesvehicularesdemexico.com/login/cliente');
    navigator.clipboard?.writeText(lines.join('\n')).then(
      () => this.toast.success('Clave copiada'),
      () => this.toast.warning('No se pudo copiar. Anótala de la ventana.'),
    );
  }

  openAddVehicleForm() {
    this.showAddVehicleForm.set(true);
  }

  cancelAddVehicleForm() {
    this.showAddVehicleForm.set(false);
    this.resetNewVehicleForm();
  }

  private resetNewVehicleForm() {
    this.newPlate = '';
    this.newCirculationCardName = '';
    this.newVehicleType = 'auto';
    this.newMake = '';
    this.newModel = '';
    this.newYear = null;
    this.newVehicleState = '';
    this.newEngomado = '';
    this.newVehicleNotes = '';
    this.newInsuranceExpiry = '';
    this.newTenencia = '';
    this.newVerificationHologram = '';
    this.newNextVerificationDate = '';
  }

  addVehicle() {
    const id = this.contactId();
    if (!id) return;
    if (!this.newMake || !this.newModel || !this.newYear) {
      this.toast.error('Selecciona marca, submarca y año');
      return;
    }
    this.isAddingVehicle.set(true);
    this.crmService.addContactVehicle(id, {
      plate: this.newPlate.trim() || '',
      circulationCardName: this.newCirculationCardName.trim() || undefined,
      vehicleType: this.newVehicleType || 'auto',
      make: this.newMake,
      model: this.newModel,
      year: this.newYear,
      state: this.newVehicleState || undefined,
      engomadoColor: this.newEngomado || undefined,
      vehicleNotes: this.newVehicleNotes.trim() || undefined,
      insuranceExpiry: this.newInsuranceExpiry || undefined,
      tenenciaStatus: this.newTenencia || undefined,
      verificationHologram: this.newVerificationHologram || undefined,
      nextVerificationDate: this.newNextVerificationDate || undefined,
    }).subscribe({
      next: () => {
        this.isAddingVehicle.set(false);
        this.resetNewVehicleForm();
        this.showAddVehicleForm.set(false);
        this.toast.success('Vehículo agregado');
        this.load(id, { quiet: true });
        this.updated.emit();
      },
      error: () => {
        this.isAddingVehicle.set(false);
        this.toast.error('Error al agregar vehículo');
      },
    });
  }

  isInsuranceExpired(date: string | null | undefined): boolean {
    if (!date) return false;
    const d = String(date).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
    const now = new Date();
    const ymd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    return d < ymd;
  }

  private patchVehicleLocal(vehicleId: string, patch: Partial<CrmContactVehicle>) {
    const current = this.data();
    if (!current) return;
    this.data.set({
      ...current,
      vehicles: (current.vehicles || []).map((v) => (v.id === vehicleId ? { ...v, ...patch } : v)),
    });
  }

  private patchVehicleDocuments(
    vehicleId: string,
    updater: (docs: CrmContactVehicleDocument[]) => CrmContactVehicleDocument[],
  ) {
    const current = this.data();
    if (!current) return;
    this.data.set({
      ...current,
      vehicles: (current.vehicles || []).map((v) =>
        v.id === vehicleId ? { ...v, documents: updater(v.documents || []) } : v,
      ),
    });
  }

  updateVehicle(v: CrmContactVehicle, field: string, value: string | number | null) {
    const payload: Record<string, string | number | null> = { [field]: value };
    this.patchVehicleLocal(v.id, { [field]: value } as Partial<CrmContactVehicle>);
    this.crmService.updateContactVehicle(v.id, payload).subscribe({
      next: (updated) => {
        if (updated?.id) this.patchVehicleLocal(v.id, updated);
        this.updated.emit();
      },
      error: () => {
        const id = this.contactId();
        if (id) this.load(id, { quiet: true });
        this.toast.error('Error al actualizar vehículo');
      },
    });
  }

  removeVehicle(vehicleId: string) {
    if (!confirm('¿Quitar este vehículo del cliente?')) return;
    this.crmService.deleteContactVehicle(vehicleId).subscribe({
      next: () => {
        const id = this.contactId();
        if (id) this.load(id, { quiet: true });
        this.updated.emit();
      },
      error: () => this.toast.error('Error al eliminar vehículo'),
    });
  }

  loadWallet(contactId: string) {
    this.walletLoading.set(true);
    this.crmService.getContactWallet(contactId).subscribe({
      next: (res) => {
        if (this.contactId() !== contactId) return;
        this.walletDocs.set(res.documents || []);
        this.walletLoading.set(false);
      },
      error: () => {
        if (this.contactId() !== contactId) return;
        this.walletDocs.set([]);
        this.walletLoading.set(false);
      },
    });
  }

  requestCreateDeal() {
    const data = this.data();
    const c = data?.contact;
    if (!c) return;
    this.createDeal.emit({
      name: c.name,
      email: c.email || undefined,
      phone: c.phone || c.whatsapp || undefined,
      contactId: c.id,
      vehicles: (data?.vehicles || []).map((v) => ({
        id: v.id,
        plate: v.plate,
        make: v.make,
        model: v.model,
        year: v.year,
      })),
    });
  }

  deleteWalletDocument(doc: { id: string; label?: string }) {
    const contactId = this.contactId();
    if (!contactId || !doc?.id) return;
    void this.confirmAndDeleteWalletDocument(contactId, doc);
  }

  private async confirmAndDeleteWalletDocument(contactId: string, doc: { id: string; label?: string }) {
    const ok = await this.toast.confirmDelete(doc.label || 'este documento', {
      title: '¿Eliminar de la cartera?',
      subtitle: 'Se quitará de la billetera del cliente. Esta acción no se puede deshacer.',
      confirmText: 'Sí, eliminar',
    });
    if (!ok) return;
    this.deletingWalletDocId.set(doc.id);
    this.crmService.deleteContactWalletDocument(contactId, doc.id).subscribe({
      next: () => {
        this.deletingWalletDocId.set(null);
        this.walletDocs.update((list) => list.filter((d) => d.id !== doc.id));
        this.toast.success('Documento eliminado de la cartera');
      },
      error: (e) => {
        this.deletingWalletDocId.set(null);
        this.toast.error(e.error?.error || 'No se pudo eliminar el documento');
      },
    });
  }

  uploadWalletDocument(event: Event) {
    const input = event.target as HTMLInputElement;
    if (!input.files?.length) return;
    const file = input.files[0];
    const contactId = this.contactId();
    if (!contactId) return;
    const label = this.walletLabel.trim() || file.name.replace(/\.[^.]+$/, '');
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    const isImage = file.type.startsWith('image/');
    if (!isPdf && !isImage) {
      this.toast.error('Sube un PDF o una imagen (JPG, PNG, WebP).');
      input.value = '';
      return;
    }
    this.uploadingWallet.set(true);
    const upload$ = isPdf ? this.uploadService.uploadDocument(file) : this.uploadService.uploadFile(file);
    upload$.subscribe({
      next: (res) => {
        this.crmService.addContactWalletDocument(contactId, {
          label,
          fileUrl: res.url,
          category: 'Otro',
        }).subscribe({
          next: () => {
            this.uploadingWallet.set(false);
            this.walletLabel = '';
            input.value = '';
            this.loadWallet(contactId);
            this.toast.success('Documento agregado a la cartera del cliente');
          },
          error: (e) => {
            this.uploadingWallet.set(false);
            input.value = '';
            this.toast.error(e.error?.error || 'No se pudo guardar en la cartera');
          },
        });
      },
      error: (e) => {
        this.uploadingWallet.set(false);
        input.value = '';
        this.toast.error(e.error?.error || 'Error al subir el archivo');
      },
    });
  }

  uploadVehicleDocument(vehicle: CrmContactVehicle, event: Event) {
    const input = event.target as HTMLInputElement;
    if (!input.files?.length) return;
    const file = input.files[0];
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    const isImage = file.type.startsWith('image/');
    if (!isPdf && !isImage) {
      this.toast.error('Sube un PDF o una imagen (JPG, PNG, WebP).');
      input.value = '';
      return;
    }

    this.uploadingVehicleId.set(vehicle.id);
    const upload$ = isPdf ? this.uploadService.uploadDocument(file) : this.uploadService.uploadFile(file);
    upload$.subscribe({
      next: (res) => {
        const label = (this.uploadLabelByVehicle[vehicle.id] || '').trim() || file.name.replace(/\.[^.]+$/, '');
        this.crmService.addContactVehicleDocument(vehicle.id, {
          fileName: file.name,
          fileUrl: res.url,
          label,
        }).subscribe({
          next: (doc) => {
            this.uploadingVehicleId.set(null);
            this.uploadLabelByVehicle[vehicle.id] = '';
            input.value = '';
            if (doc?.id) {
              this.patchVehicleDocuments(vehicle.id, (docs) => [...docs, doc]);
            } else {
              const id = this.contactId();
              if (id) this.load(id, { quiet: true });
            }
            this.updated.emit();
            this.toast.success('Documento subido');
          },
          error: (e) => {
            this.uploadingVehicleId.set(null);
            input.value = '';
            this.toast.error(e.error?.error || 'Error al guardar el documento');
          },
        });
      },
      error: (e) => {
        this.uploadingVehicleId.set(null);
        input.value = '';
        const msg =
          e?.status === 413
            ? (e?.error?.error || 'El archivo es muy pesado (máx. 40 MB). Comprime el PDF e inténtalo de nuevo.')
            : e?.error?.error || 'Error al subir el archivo';
        this.toast.error(msg);
      },
    });
  }

  openPreview(doc: CrmContactVehicleDocument) {
    const raw = this.previewFileUrl(doc.fileUrl);
    this.previewSafeUrl.set(
      raw ? this.sanitizer.bypassSecurityTrustResourceUrl(raw) : null,
    );
    this.previewDoc.set(doc);
    document.body.style.overflow = 'hidden';
  }

  closePreview() {
    this.previewDoc.set(null);
    this.previewSafeUrl.set(null);
    document.body.style.overflow = '';
  }

  previewFileUrl(url: string): string {
    if (!url) return '';
    if (url.startsWith('http')) return url;
    const base = environment.apiUrl.replace(/\/api\/?$/, '');
    return `${base}${url.startsWith('/') ? url : `/${url}`}`;
  }

  safePreviewUrl(_url?: string) {
    return this.previewSafeUrl();
  }

  isPdfUrl(url: string): boolean {
    return /\.pdf($|\?)/i.test(url || '');
  }

  isImageUrl(url: string): boolean {
    return /\.(jpe?g|png|webp|gif)($|\?)/i.test(url || '');
  }

  downloadDocument(doc: CrmContactVehicleDocument) {
    const name = doc.fileName || doc.label || 'documento';
    const a = document.createElement('a');
    a.href = this.previewFileUrl(doc.fileUrl);
    a.target = '_blank';
    a.rel = 'noopener';
    a.download = name;
    a.click();
  }

  startLabelEdit(doc: CrmContactVehicleDocument) {
    this.labelingDocId.set(doc.id);
    this.labelDraft = doc.label || doc.fileName || '';
  }

  cancelLabelEdit() {
    this.labelingDocId.set(null);
    this.labelDraft = '';
  }

  saveLabel(doc: CrmContactVehicleDocument) {
    const label = this.labelDraft.trim();
    if (!label) {
      this.toast.error('Escribe una etiqueta para el documento');
      return;
    }
    this.crmService.updateContactVehicleDocument(doc.id, label).subscribe({
      next: (updated) => {
        this.labelingDocId.set(null);
        this.labelDraft = '';
        const vehicleId =
          updated?.vehicleId ||
          doc.vehicleId ||
          this.data()?.vehicles?.find((v) => (v.documents || []).some((d) => d.id === doc.id))?.id;
        if (vehicleId) {
          this.patchVehicleDocuments(vehicleId, (docs) =>
            docs.map((d) => (d.id === doc.id ? { ...d, ...(updated || {}), label } : d)),
          );
        } else {
          const id = this.contactId();
          if (id) this.load(id, { quiet: true });
        }
        this.toast.success('Etiqueta actualizada');
      },
      error: (e) => this.toast.error(e.error?.error || 'Error al guardar etiqueta'),
    });
  }

  deleteVehicleDocument(doc: CrmContactVehicleDocument) {
    if (!confirm('¿Eliminar este documento del vehículo?')) return;
    this.crmService.deleteContactVehicleDocument(doc.id).subscribe({
      next: () => {
        const vehicleId =
          doc.vehicleId ||
          this.data()?.vehicles?.find((v) => (v.documents || []).some((d) => d.id === doc.id))?.id;
        if (vehicleId) {
          this.patchVehicleDocuments(vehicleId, (docs) => docs.filter((d) => d.id !== doc.id));
        } else {
          const id = this.contactId();
          if (id) this.load(id, { quiet: true });
        }
        this.updated.emit();
        this.toast.success('Documento eliminado');
      },
      error: () => this.toast.error('Error al eliminar documento'),
    });
  }

}
