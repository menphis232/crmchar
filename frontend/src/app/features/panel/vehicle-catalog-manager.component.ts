import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { LucideCar, LucidePlus, LucideSearch, LucideTrash2 } from '@lucide/angular';
import { VehicleCatalogEntry, VehicleCatalogService } from '../../core/vehicle-catalog.service';
import { ToastService } from '../../core/toast.service';
import { VehicleKind } from '../../shared/mexico-vehicle-catalog';

@Component({
  selector: 'app-vehicle-catalog-manager',
  standalone: true,
  imports: [CommonModule, FormsModule, LucideCar, LucidePlus, LucideSearch, LucideTrash2],
  template: `
    <div class="vcat-wrap">
      <div class="vcat-header">
        <div>
          <h2 class="card-title">Catálogo de vehículos</h2>
          <p class="card-desc">
            Agrega marcas, modelos, submodelos y años que no aparezcan en el catálogo base. Se reflejan automáticamente en los selectores del CRM y del panel de clientes.
          </p>
        </div>
      </div>

      <form class="dash-card vcat-form" (ngSubmit)="save()">
        <div class="vcat-form-row">
          <div class="form-group">
            <label>Tipo</label>
            <select [(ngModel)]="vehicleType" name="vehicleType">
              <option value="auto">Auto</option>
              <option value="moto">Moto</option>
            </select>
          </div>
          <div class="form-group">
            <label>Marca *</label>
            <input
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
          <div class="form-group">
            <label>Modelo *</label>
            <input
              type="text"
              [(ngModel)]="model"
              name="model"
              placeholder="Ej. Dolphin Mini, Tiggo 4 Pro..."
              required
            />
          </div>
          <div class="form-group">
            <label>Submodelo / versión (opcional)</label>
            <input
              type="text"
              [(ngModel)]="submodel"
              name="submodel"
              placeholder="Ej. GLX, Plus, Turbo..."
            />
          </div>
          <div class="form-group vcat-year">
            <label>Año desde</label>
            <input
              type="number"
              [(ngModel)]="yearFrom"
              name="yearFrom"
              min="1900"
              max="2100"
              placeholder="Ej. 2020"
            />
          </div>
          <div class="form-group vcat-year">
            <label>Año hasta</label>
            <input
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
          <button type="submit" class="btn-copy" [disabled]="saving()">
            <svg lucidePlus [size]="15" aria-hidden="true"></svg>
            {{ saving() ? 'Guardando...' : 'Agregar al catálogo' }}
          </button>
        </div>
      </form>

      <div class="dash-card vcat-list-card">
        <div class="vcat-list-head">
          <strong>Registros agregados ({{ filteredEntries().length }})</strong>
          <div class="vcat-search">
            <svg lucideSearch [size]="15" aria-hidden="true"></svg>
            <input
              type="text"
              [ngModel]="search()"
              (ngModelChange)="search.set($event)"
              placeholder="Buscar marca, modelo o submodelo..."
            />
          </div>
        </div>

        @if (!filteredEntries().length) {
          <div class="vcat-empty">
            <svg lucideCar [size]="32" aria-hidden="true"></svg>
            <p>Aún no has agregado vehículos personalizados.</p>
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
                  <th class="vcat-col-act"></th>
                </tr>
              </thead>
              <tbody>
                @for (item of filteredEntries(); track item.id) {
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
                    <td class="vcat-col-act">
                      <button
                        type="button"
                        class="btn-ghost small vcat-del"
                        title="Eliminar"
                        [disabled]="deletingId() === item.id"
                        (click)="remove(item)"
                      >
                        <svg lucideTrash2 [size]="14" aria-hidden="true"></svg>
                      </button>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      </div>
    </div>
  `,
  styles: [`
    .vcat-wrap { display: flex; flex-direction: column; gap: 16px; }
    .vcat-form { padding: 18px 20px; }
    .vcat-form-row {
      display: grid;
      grid-template-columns: 110px 1fr 1fr 1fr 110px 110px;
      gap: 12px;
      align-items: end;
    }
    @media (max-width: 1024px) {
      .vcat-form-row { grid-template-columns: repeat(2, 1fr); }
    }
    @media (max-width: 600px) {
      .vcat-form-row { grid-template-columns: 1fr; }
    }
    .vcat-form-actions { margin-top: 14px; display: flex; justify-content: flex-end; }
    .vcat-form-actions .btn-copy { display: inline-flex; align-items: center; gap: 6px; }
    .vcat-list-card { padding: 18px 20px; }
    .vcat-list-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 14px;
    }
    .vcat-search {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      border: 1px solid var(--mon-border);
      border-radius: 8px;
      padding: 6px 10px;
      min-width: 240px;
    }
    .vcat-search input {
      border: none;
      background: transparent;
      outline: none;
      color: var(--mon-text);
      width: 100%;
      font-size: 13px;
    }
    .vcat-empty {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
      padding: 28px 16px;
      color: var(--mon-muted);
      text-align: center;
    }
    .vcat-table-wrap { overflow-x: auto; }
    .vcat-table { width: 100%; border-collapse: collapse; font-size: 14px; }
    .vcat-table th, .vcat-table td {
      padding: 10px 12px;
      text-align: left;
      border-bottom: 1px solid var(--mon-border);
      color: var(--mon-text);
    }
    .vcat-table th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--mon-muted);
    }
    .vcat-pill {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 12px;
      background: rgba(99, 102, 241, 0.14);
      color: var(--mon-text);
    }
    .vcat-col-act { width: 48px; text-align: right !important; }
    .vcat-del { color: #ef4444; }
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

  existingMakes = computed(() => this.catalog.getMakes(this.vehicleType));

  filteredEntries = computed(() => {
    const q = this.search().trim().toLowerCase();
    const list = this.catalog.entries();
    if (!q) return list;
    return list.filter((e) =>
      `${e.make} ${e.model} ${e.submodel || ''} ${e.vehicleType}`.toLowerCase().includes(q),
    );
  });

  ngOnInit() {
    this.catalog.reload();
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
