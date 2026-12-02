import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { LucideCar, LucidePencil, LucidePlus, LucideSearch, LucideTrash2 } from '@lucide/angular';
import { VehicleCatalogEntry, VehicleCatalogService } from '../../core/vehicle-catalog.service';
import { ToastService } from '../../core/toast.service';
import { VehicleKind, getVehicleMakes, getVehicleModels } from '../../shared/mexico-vehicle-catalog';

interface CatalogRow {
  key: string;
  source: 'custom' | 'base';
  id?: string;
  vehicleType: VehicleKind;
  make: string;
  model: string;
  submodel: string | null;
  yearFrom: number | null;
  yearTo: number | null;
  raw?: VehicleCatalogEntry;
}

@Component({
  selector: 'app-vehicle-catalog-manager',
  standalone: true,
  imports: [CommonModule, FormsModule, LucideCar, LucidePencil, LucidePlus, LucideSearch, LucideTrash2],
  template: `
    <div class="vcat-wrap">
      <div class="vcat-header">
        <div>
          <h2 class="card-title">Catálogo de vehículos</h2>
          <p class="card-desc">
            Administra las marcas, modelos, submodelos y años disponibles en los selectores del CRM y del panel de clientes.
          </p>
        </div>
      </div>

      <form class="dash-card vcat-form" (ngSubmit)="save()">
        <div class="vcat-form-grid">
          <div class="vcat-field">
            <label for="vcat-type">Tipo</label>
            <select id="vcat-type" [(ngModel)]="vehicleType" name="vehicleType">
              <option value="auto">Auto</option>
              <option value="moto">Moto</option>
            </select>
          </div>

          <div class="vcat-field">
            <label for="vcat-make">Marca *</label>
            <input
              id="vcat-make"
              type="text"
              [(ngModel)]="make"
              name="make"
              list="vcat-makes-datalist"
              placeholder="Ej. BYD, Chirey, Nissan..."
              required
            />
            <datalist id="vcat-makes-datalist">
              @for (m of existingMakes(); track m) {
                <option [value]="m"></option>
              }
            </datalist>
          </div>

          <div class="vcat-field">
            <label for="vcat-model">Modelo *</label>
            <input
              id="vcat-model"
              type="text"
              [(ngModel)]="model"
              name="model"
              placeholder="Ej. Dolphin Mini, Tiggo 4 Pro..."
              required
            />
          </div>

          <div class="vcat-field">
            <label for="vcat-submodel">Submodelo / versión (opcional)</label>
            <input
              id="vcat-submodel"
              type="text"
              [(ngModel)]="submodel"
              name="submodel"
              placeholder="Ej. GLX, Plus, Turbo..."
            />
          </div>

          <div class="vcat-field">
            <label for="vcat-yfrom">Año desde (opcional)</label>
            <input
              id="vcat-yfrom"
              type="number"
              [(ngModel)]="yearFrom"
              name="yearFrom"
              min="1900"
              max="2100"
              placeholder="Ej. 2020"
            />
          </div>

          <div class="vcat-field">
            <label for="vcat-yto">Año hasta (opcional)</label>
            <input
              id="vcat-yto"
              type="number"
              [(ngModel)]="yearTo"
              name="yearTo"
              min="1900"
              max="2100"
              placeholder="Ej. 2027"
            />
          </div>
        </div>

        <div class="vcat-form-actions">
          @if (make || model || submodel || yearFrom || yearTo) {
            <button type="button" class="btn-ghost small" (click)="resetForm()">Limpiar</button>
          }
          <button type="submit" class="btn-copy vcat-submit" [disabled]="saving()">
            <svg lucidePlus [size]="15" aria-hidden="true"></svg>
            {{ saving() ? 'Guardando...' : 'Agregar al catálogo' }}
          </button>
        </div>
      </form>

      <div class="dash-card vcat-list-card">
        <div class="vcat-list-head">
          <div class="vcat-filters" role="tablist" aria-label="Filtrar catálogo">
            <button type="button" class="vcat-filter-btn" [class.active]="filter() === 'all'" (click)="setFilter('all')">
              Todos ({{ allRows().length }})
            </button>
            <button type="button" class="vcat-filter-btn" [class.active]="filter() === 'custom'" (click)="setFilter('custom')">
              Personalizados ({{ customCount() }})
            </button>
            <button type="button" class="vcat-filter-btn" [class.active]="filter() === 'auto'" (click)="setFilter('auto')">
              Autos
            </button>
            <button type="button" class="vcat-filter-btn" [class.active]="filter() === 'moto'" (click)="setFilter('moto')">
              Motos
            </button>
          </div>

          <div class="vcat-search">
            <svg lucideSearch [size]="15" aria-hidden="true"></svg>
            <input
              type="text"
              [ngModel]="search()"
              (ngModelChange)="onSearch($event)"
              placeholder="Buscar marca, modelo o submodelo..."
            />
          </div>
        </div>

        @if (!filteredRows().length) {
          <div class="vcat-empty">
            <svg lucideCar [size]="32" aria-hidden="true"></svg>
            <p>No hay resultados con ese filtro.</p>
          </div>
        } @else {
          <div class="vcat-table-wrap">
            <table class="vcat-table">
              <thead>
                <tr>
                  <th>Tipo</th>
                  <th>Marca</th>
                  <th>Modelo</th>
                  <th>Submodelo</th>
                  <th>Años</th>
                  <th>Origen</th>
                  <th class="vcat-col-act">Acciones</th>
                </tr>
              </thead>
              <tbody>
                @for (item of pagedRows(); track item.key) {
                  <tr>
                    <td>
                      <span class="vcat-pill">{{ item.vehicleType === 'moto' ? 'Moto' : 'Auto' }}</span>
                    </td>
                    <td><strong>{{ item.make }}</strong></td>
                    <td>{{ item.model }}</td>
                    <td>{{ item.submodel || '—' }}</td>
                    <td>
                      @if (item.yearFrom && item.yearTo) {
                        {{ item.yearFrom === item.yearTo ? item.yearFrom : (item.yearFrom + ' – ' + item.yearTo) }}
                      } @else {
                        Todos
                      }
                    </td>
                    <td>
                      <span class="vcat-origin" [class.custom]="item.source === 'custom'">
                        {{ item.source === 'custom' ? 'Agregado' : 'Base' }}
                      </span>
                    </td>
                    <td class="vcat-col-act">
                      <div class="vcat-row-actions">
                        <button
                          type="button"
                          class="btn-ghost small vcat-act-btn"
                          [title]="item.source === 'custom' ? 'Editar / duplicar' : 'Agregar submodelo o años'"
                          (click)="prefillFromRow(item)"
                        >
                          <svg lucidePencil [size]="13" aria-hidden="true"></svg>
                        </button>
                        @if (item.source === 'custom' && item.raw) {
                          <button
                            type="button"
                            class="btn-ghost small vcat-act-btn vcat-del"
                            title="Eliminar"
                            [disabled]="deletingId() === item.raw.id"
                            (click)="remove(item.raw)"
                          >
                            <svg lucideTrash2 [size]="13" aria-hidden="true"></svg>
                          </button>
                        }
                      </div>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>

          @if (totalPages() > 1) {
            <div class="vcat-pager">
              <span class="vcat-pager-info">
                Mostrando {{ pageStart() }}–{{ pageEnd() }} de {{ filteredRows().length }}
              </span>
              <div class="vcat-pager-btns">
                <button type="button" class="btn-ghost small" [disabled]="page() <= 1" (click)="page.set(page() - 1)">
                  Anterior
                </button>
                <span class="vcat-pager-num">{{ page() }} / {{ totalPages() }}</span>
                <button type="button" class="btn-ghost small" [disabled]="page() >= totalPages()" (click)="page.set(page() + 1)">
                  Siguiente
                </button>
              </div>
            </div>
          }
        }
      </div>
    </div>
  `,
  styles: [`
    .vcat-wrap { display: flex; flex-direction: column; gap: 16px; }
    .vcat-form { padding: 20px 22px; }
    .vcat-form-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 14px 16px;
    }
    @media (max-width: 900px) {
      .vcat-form-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (max-width: 600px) {
      .vcat-form-grid { grid-template-columns: 1fr; }
    }
    .vcat-field {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }
    .vcat-field label {
      font-size: 12px;
      font-weight: 600;
      color: var(--mon-muted, #676879);
      margin: 0;
    }
    .vcat-field input,
    .vcat-field select {
      width: 100%;
      height: 40px;
      padding: 8px 12px;
      border: 1px solid var(--mon-border, #d8dce6);
      border-radius: 8px;
      background: var(--mon-surface, #ffffff);
      color: var(--mon-text, #1f2430);
      font-size: 14px;
      box-sizing: border-box;
      outline: none;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    .vcat-field input:focus,
    .vcat-field select:focus {
      border-color: var(--mon-primary, #0073ea);
      box-shadow: 0 0 0 3px rgba(0, 115, 234, 0.12);
    }
    .vcat-form-actions {
      margin-top: 16px;
      padding-top: 14px;
      border-top: 1px solid var(--mon-border, #e6e9ef);
      display: flex;
      justify-content: flex-end;
      align-items: center;
      gap: 10px;
    }
    .vcat-submit {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 40px;
      padding: 0 18px;
      font-weight: 600;
    }
    .vcat-list-card { padding: 18px 22px; }
    .vcat-list-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 14px;
    }
    .vcat-filters {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .vcat-filter-btn {
      border: 1px solid var(--mon-border, #d8dce6);
      background: transparent;
      color: var(--mon-muted, #676879);
      border-radius: 8px;
      padding: 6px 12px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .vcat-filter-btn.active {
      background: var(--mon-primary, #0073ea);
      border-color: var(--mon-primary, #0073ea);
      color: #fff;
    }
    .vcat-search {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      border: 1px solid var(--mon-border, #d8dce6);
      border-radius: 8px;
      padding: 0 12px;
      height: 38px;
      min-width: 260px;
      background: var(--mon-surface, #ffffff);
      color: var(--mon-muted, #676879);
    }
    .vcat-search input {
      border: none;
      background: transparent;
      outline: none;
      color: var(--mon-text, #1f2430);
      width: 100%;
      font-size: 13px;
    }
    .vcat-empty {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
      padding: 32px 16px;
      color: var(--mon-muted, #676879);
      text-align: center;
    }
    .vcat-table-wrap { overflow-x: auto; }
    .vcat-table { width: 100%; border-collapse: collapse; font-size: 14px; }
    .vcat-table th, .vcat-table td {
      padding: 10px 12px;
      text-align: left;
      border-bottom: 1px solid var(--mon-border, #e6e9ef);
      color: var(--mon-text, #1f2430);
      vertical-align: middle;
    }
    .vcat-table th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--mon-muted, #676879);
      font-weight: 600;
    }
    .vcat-pill {
      display: inline-block;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: rgba(0, 115, 234, 0.12);
      color: var(--mon-primary, #0073ea);
    }
    .vcat-origin {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 6px;
      font-size: 12px;
      background: rgba(103, 104, 121, 0.12);
      color: var(--mon-muted, #676879);
    }
    .vcat-origin.custom {
      background: rgba(0, 200, 117, 0.14);
      color: #00864e;
      font-weight: 600;
    }
    .vcat-col-act { width: 96px; text-align: right !important; }
    .vcat-row-actions { display: inline-flex; gap: 6px; justify-content: flex-end; }
    .vcat-act-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 30px;
      height: 30px;
      padding: 0;
    }
    .vcat-del { color: #ef4444; }
    .vcat-pager {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 14px;
      padding-top: 12px;
      border-top: 1px solid var(--mon-border, #e6e9ef);
    }
    .vcat-pager-info, .vcat-pager-num {
      font-size: 13px;
      color: var(--mon-muted, #676879);
    }
    .vcat-pager-btns { display: inline-flex; align-items: center; gap: 8px; }
  `],
})
export class VehicleCatalogManagerComponent implements OnInit {
  private catalog = inject(VehicleCatalogService);
  private toast = inject(ToastService);

  vehicleType: VehicleKind = 'auto';
  make = '';
  model = '';
  submodel = '';
  yearFrom: number | null = null;
  yearTo: number | null = null;

  saving = signal(false);
  deletingId = signal<string | null>(null);
  search = signal('');
  filter = signal<'all' | 'custom' | 'auto' | 'moto'>('all');
  page = signal(1);
  readonly pageSize = 30;

  existingMakes = computed(() => this.catalog.getMakes(this.vehicleType));
  customCount = computed(() => this.catalog.entries().length);

  private readonly baseRows: CatalogRow[] = this.buildBaseRows();

  allRows = computed<CatalogRow[]>(() => {
    const custom: CatalogRow[] = this.catalog.entries().map((e) => ({
      key: `c:${e.id}`,
      source: 'custom',
      id: e.id,
      vehicleType: e.vehicleType,
      make: e.make,
      model: e.model,
      submodel: e.submodel,
      yearFrom: e.yearFrom,
      yearTo: e.yearTo,
      raw: e,
    }));
    return [...custom, ...this.baseRows];
  });

  filteredRows = computed<CatalogRow[]>(() => {
    const f = this.filter();
    const q = this.search().trim().toLowerCase();
    return this.allRows().filter((r) => {
      if (f === 'custom' && r.source !== 'custom') return false;
      if (f === 'auto' && r.vehicleType !== 'auto') return false;
      if (f === 'moto' && r.vehicleType !== 'moto') return false;
      if (!q) return true;
      return `${r.make} ${r.model} ${r.submodel || ''} ${r.vehicleType}`.toLowerCase().includes(q);
    });
  });

  totalPages = computed(() => Math.max(1, Math.ceil(this.filteredRows().length / this.pageSize)));

  pagedRows = computed(() => {
    const p = Math.min(this.page(), this.totalPages());
    const start = (p - 1) * this.pageSize;
    return this.filteredRows().slice(start, start + this.pageSize);
  });

  pageStart = computed(() => (this.filteredRows().length ? (this.page() - 1) * this.pageSize + 1 : 0));
  pageEnd = computed(() => Math.min(this.page() * this.pageSize, this.filteredRows().length));

  ngOnInit() {
    this.catalog.reload();
  }

  private buildBaseRows(): CatalogRow[] {
    const out: CatalogRow[] = [];
    for (const kind of ['auto', 'moto'] as VehicleKind[]) {
      for (const make of getVehicleMakes(kind)) {
        for (const model of getVehicleModels(make, kind)) {
          out.push({
            key: `b:${kind}:${make}:${model}`,
            source: 'base',
            vehicleType: kind,
            make,
            model,
            submodel: null,
            yearFrom: null,
            yearTo: null,
          });
        }
      }
    }
    return out;
  }

  setFilter(f: 'all' | 'custom' | 'auto' | 'moto') {
    this.filter.set(f);
    this.page.set(1);
  }

  onSearch(val: string) {
    this.search.set(val);
    this.page.set(1);
  }

  prefillFromRow(item: CatalogRow) {
    this.vehicleType = item.vehicleType;
    this.make = item.make;
    this.model = item.model;
    this.submodel = item.submodel || '';
    this.yearFrom = item.yearFrom;
    this.yearTo = item.yearTo;
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  resetForm() {
    this.make = '';
    this.model = '';
    this.submodel = '';
    this.yearFrom = null;
    this.yearTo = null;
  }

  save() {
    const make = this.make.trim();
    const model = this.model.trim();
    if (!make || !model) {
      this.toast.warning('Escribe la marca y el modelo.', 'Datos incompletos');
      return;
    }
    this.saving.set(true);
    this.catalog.addEntry({
      vehicleType: this.vehicleType,
      make,
      model,
      submodel: this.submodel.trim() || null,
      yearFrom: this.yearFrom || null,
      yearTo: this.yearTo || null,
    }).subscribe({
      next: () => {
        this.saving.set(false);
        this.model = '';
        this.submodel = '';
        this.toast.success('Agregado al catálogo de vehículos', 'Listo');
      },
      error: (err) => {
        this.saving.set(false);
        this.toast.error(err?.error?.error || 'No se pudo guardar', 'Error');
      },
    });
  }

  remove(item: VehicleCatalogEntry) {
    if (this.deletingId()) return;
    this.deletingId.set(item.id);
    this.catalog.deleteEntry(item.id).subscribe({
      next: () => {
        this.deletingId.set(null);
        this.toast.success('Eliminado del catálogo', 'Listo');
      },
      error: () => {
        this.deletingId.set(null);
        this.toast.error('No se pudo eliminar', 'Error');
      },
    });
  }
}
