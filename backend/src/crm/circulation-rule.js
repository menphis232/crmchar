/**
 * Regla de circulación configurada por el gestor (aplica a los vehículos de sus clientes).
 * Si el gestor elige un día, ese día es el de restricción para todos sus vehículos y se
 * ignora el calendario por engomado/holograma. Sin configurar = calendario oficial por placa.
 */

export const RESTRICTION_DAY_KEYS = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo'];

export function sanitizeRestrictionDay(value) {
  const key = String(value || '').trim().toLowerCase();
  return RESTRICTION_DAY_KEYS.includes(key) ? key : null;
}

/** Recibe el JSON guardado en users.circulation_settings (string u objeto) y devuelve el día o null. */
export function restrictionDayFromSettings(raw) {
  if (!raw) return null;
  let settings = raw;
  if (typeof raw === 'string') {
    try { settings = JSON.parse(raw); } catch { return null; }
  }
  return sanitizeRestrictionDay(settings?.restrictionDay);
}
