import { Injectable, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { tap } from 'rxjs/operators';
import { environment } from '../../environments/environment';
import {
  VehicleKind,
  getVehicleMakes,
  getVehicleModels,
  getVehicleYears,
  normalizeVehicleKind,
} from '../shared/mexico-vehicle-catalog';

export interface VehicleCatalogEntry {
  id: string;
  vehicleType: VehicleKind;
  make: string;
  model: string;
  submodel: string | null;
  yearFrom: number | null;
  yearTo: number | null;
  createdAt?: string;
}

@Injectable({ providedIn: 'root' })
export class VehicleCatalogService {
  private http = inject(HttpClient);
  private base = `${environment.apiUrl}/vehicle-catalog`;

  readonly entries = signal<VehicleCatalogEntry[]>([]);
  readonly loaded = signal(false);
  private loadingStarted = false;

  ensureLoaded() {
    if (this.loadingStarted) return;
    this.loadingStarted = true;
    this.reload();
  }

  reload() {
    this.http.get<VehicleCatalogEntry[]>(this.base).subscribe({
      next: (rows) => {
        this.entries.set(Array.isArray(rows) ? rows : []);
        this.loaded.set(true);
      },
      error: () => {
        this.loaded.set(true);
      },
    });
  }

  addEntry(data: {
    vehicleType: VehicleKind;
    make: string;
    model: string;
    submodel?: string | null;
    yearFrom?: number | null;
    yearTo?: number | null;
  }) {
    return this.http.post<VehicleCatalogEntry>(this.base, data).pipe(
      tap((saved) => {
        this.entries.update((list) => {
          const idx = list.findIndex((e) => e.id === saved.id);
          if (idx >= 0) {
            const copy = [...list];
            copy[idx] = saved;
            return copy;
          }
          return [saved, ...list];
        });
      }),
    );
  }

  deleteEntry(id: string) {
    return this.http.delete<{ ok: boolean }>(`${this.base}/${id}`).pipe(
      tap(() => {
        this.entries.update((list) => list.filter((e) => e.id !== id));
      }),
    );
  }

  /** Etiqueta de modelo/submodelo para el selector. */
  entryModelLabel(e: VehicleCatalogEntry): string {
    return e.submodel ? `${e.model} ${e.submodel}` : e.model;
  }

  getMakes(kind: VehicleKind = 'auto'): string[] {
    const k = normalizeVehicleKind(kind);
    const set = new Set<string>(getVehicleMakes(k));
    for (const e of this.entries()) {
      if (e.vehicleType === k && e.make) set.add(e.make);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'es'));
  }

  getModels(make: string, kind: VehicleKind = 'auto'): string[] {
    if (!make) return [];
    const k = normalizeVehicleKind(kind);
    const mkLower = make.trim().toLowerCase();
    const set = new Set<string>(getVehicleModels(make, k));
    for (const e of this.entries()) {
      if (e.vehicleType === k && e.make.trim().toLowerCase() === mkLower) {
        if (e.model) set.add(e.model);
        if (e.submodel) set.add(this.entryModelLabel(e));
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'es'));
  }

  getYears(make?: string, model?: string, kind: VehicleKind = 'auto'): number[] {
    const k = normalizeVehicleKind(kind);
    const set = new Set<number>(getVehicleYears());
    const mkLower = (make || '').trim().toLowerCase();
    const mdLower = (model || '').trim().toLowerCase();
    for (const e of this.entries()) {
      if (e.vehicleType !== k) continue;
      if (mkLower && e.make.trim().toLowerCase() !== mkLower) continue;
      const fullLabel = this.entryModelLabel(e).toLowerCase();
      if (mdLower && e.model.trim().toLowerCase() !== mdLower && fullLabel !== mdLower) continue;
      if (e.yearFrom != null && e.yearTo != null) {
        const from = Math.max(1900, Math.min(e.yearFrom, e.yearTo));
        const to = Math.min(2100, Math.max(e.yearFrom, e.yearTo));
        for (let y = from; y <= to; y++) set.add(y);
      }
    }
    return Array.from(set).sort((a, b) => b - a);
  }
}
