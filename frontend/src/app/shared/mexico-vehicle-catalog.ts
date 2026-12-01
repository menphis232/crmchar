import carsData from './data/mexico-vehicles.json';
import motorcyclesData from './data/mexico-motorcycles.json';

export type VehicleKind = 'auto' | 'moto';

const CARS = carsData as Record<string, string[]>;
const MOTOS = motorcyclesData as Record<string, string[]>;

function catalogFor(kind: VehicleKind = 'auto'): Record<string, string[]> {
  return kind === 'moto' ? MOTOS : CARS;
}

export function normalizeVehicleKind(value: unknown): VehicleKind {
  return String(value || '').toLowerCase() === 'moto' ? 'moto' : 'auto';
}

export function getVehicleMakes(kind: VehicleKind = 'auto'): string[] {
  return Object.keys(catalogFor(kind)).sort((a, b) => a.localeCompare(b, 'es'));
}

export function getVehicleModels(make: string, kind: VehicleKind = 'auto'): string[] {
  if (!make) return [];
  const models = catalogFor(kind)[make] || [];
  return [...models].sort((a, b) => a.localeCompare(b, 'es'));
}

export function getVehicleYears(minYear = 1990): number[] {
  const max = new Date().getFullYear() + 1;
  const years: number[] = [];
  for (let y = max; y >= minYear; y--) years.push(y);
  return years;
}

export function formatVehicleLabel(v: {
  make?: string | null;
  model?: string | null;
  year?: number | null;
  vehicleType?: string | null;
}): string {
  const parts = [v.make, v.model, v.year].filter(Boolean);
  const label = parts.join(' ') || '';
  if (!label) return '';
  return normalizeVehicleKind(v.vehicleType) === 'moto' ? `Moto · ${label}` : label;
}
