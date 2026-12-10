/** 32 entidades federativas de México (orden alfabético). */
export const MEXICO_STATES = [
  'Aguascalientes',
  'Baja California',
  'Baja California Sur',
  'Campeche',
  'Chiapas',
  'Chihuahua',
  'Ciudad de México',
  'Coahuila',
  'Colima',
  'Durango',
  'Estado de México',
  'Guanajuato',
  'Guerrero',
  'Hidalgo',
  'Jalisco',
  'Michoacán',
  'Morelos',
  'Nayarit',
  'Nuevo León',
  'Oaxaca',
  'Puebla',
  'Querétaro',
  'Quintana Roo',
  'San Luis Potosí',
  'Sinaloa',
  'Sonora',
  'Tabasco',
  'Tamaulipas',
  'Tlaxcala',
  'Veracruz',
  'Yucatán',
  'Zacatecas',
];

const STATE_SET = new Set(MEXICO_STATES.map((s) => s.toLowerCase()));

/** Devuelve el nombre canónico del estado o null si es inválido/vacío. */
export function sanitizeMexicoState(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (!STATE_SET.has(raw.toLowerCase())) return undefined; // inválido
  const found = MEXICO_STATES.find((s) => s.toLowerCase() === raw.toLowerCase());
  return found || null;
}
