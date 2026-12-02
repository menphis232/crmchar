import { Router } from 'express';
import { v4 as uuid } from 'uuid';
import { get, query, run } from '../db.js';
import { authRequired, requireRole } from '../middleware/auth.js';
import { orgId } from '../utils/org-access.js';

const router = Router();

function cleanStr(val, max = 120) {
  return String(val || '').trim().replace(/\s+/g, ' ').slice(0, max);
}

function parseYear(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = parseInt(String(val), 10);
  if (!Number.isFinite(n) || n < 1900 || n > 2100) return null;
  return n;
}

function mapRow(r) {
  return {
    id: r.id,
    vehicleType: r.vehicle_type === 'moto' ? 'moto' : 'auto',
    make: r.make,
    model: r.model,
    submodel: r.submodel || null,
    yearFrom: r.year_from != null ? Number(r.year_from) : null,
    yearTo: r.year_to != null ? Number(r.year_to) : null,
    createdAt: r.created_at,
  };
}

/**
 * GET /api/vehicle-catalog
 * Devuelve las marcas/modelos/submodelos/años personalizados para alimentar todos los selectores.
 */
router.get('/', async (_req, res) => {
  try {
    const rows = await query(
      `SELECT id, vehicle_type, make, model, submodel, year_from, year_to, created_at
       FROM vehicle_catalog_entries
       ORDER BY make ASC, model ASC, submodel ASC`,
    );
    res.json(rows.map(mapRow));
  } catch (err) {
    console.error('vehicle-catalog GET error:', err);
    res.status(500).json({ error: 'Error al cargar catálogo de vehículos' });
  }
});

/**
 * POST /api/vehicle-catalog
 * Agrega una marca / modelo / submodelo / rango de años al catálogo.
 */
router.post('/', authRequired, requireRole('gestor', 'admin', 'super_admin'), async (req, res) => {
  try {
    const vehicleType = req.body?.vehicleType === 'moto' ? 'moto' : 'auto';
    const make = cleanStr(req.body?.make, 100);
    const model = cleanStr(req.body?.model, 120);
    const submodel = cleanStr(req.body?.submodel, 120) || null;
    let yearFrom = parseYear(req.body?.yearFrom);
    let yearTo = parseYear(req.body?.yearTo);

    if (!make) return res.status(400).json({ error: 'Escribe la marca del vehículo.' });
    if (!model) return res.status(400).json({ error: 'Escribe el modelo del vehículo.' });
    if (yearFrom != null && yearTo == null) yearTo = yearFrom;
    if (yearTo != null && yearFrom == null) yearFrom = yearTo;
    if (yearFrom != null && yearTo != null && yearFrom > yearTo) {
      [yearFrom, yearTo] = [yearTo, yearFrom];
    }

    const uid = orgId(req);
    const existing = await get(
      `SELECT id FROM vehicle_catalog_entries
       WHERE vehicle_type = ?
         AND LOWER(make) = LOWER(?)
         AND LOWER(model) = LOWER(?)
         AND LOWER(COALESCE(submodel, '')) = LOWER(COALESCE(?, ''))
       LIMIT 1`,
      [vehicleType, make, model, submodel || ''],
    );
    if (existing) {
      // Actualiza el rango de años si ya existe la combinación
      await run(
        `UPDATE vehicle_catalog_entries
         SET year_from = COALESCE(?, year_from),
             year_to = COALESCE(?, year_to)
         WHERE id = ?`,
        [yearFrom, yearTo, existing.id],
      );
      const updated = await get(
        'SELECT id, vehicle_type, make, model, submodel, year_from, year_to, created_at FROM vehicle_catalog_entries WHERE id = ?',
        [existing.id],
      );
      return res.json(mapRow(updated));
    }

    const id = uuid();
    await run(
      `INSERT INTO vehicle_catalog_entries
         (id, user_id, vehicle_type, make, model, submodel, year_from, year_to)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, uid, vehicleType, make, model, submodel, yearFrom, yearTo],
    );
    const created = await get(
      'SELECT id, vehicle_type, make, model, submodel, year_from, year_to, created_at FROM vehicle_catalog_entries WHERE id = ?',
      [id],
    );
    res.status(201).json(mapRow(created));
  } catch (err) {
    console.error('vehicle-catalog POST error:', err);
    res.status(500).json({ error: 'No se pudo guardar en el catálogo' });
  }
});

/**
 * DELETE /api/vehicle-catalog/:id
 */
router.delete('/:id', authRequired, requireRole('gestor', 'admin', 'super_admin'), async (req, res) => {
  try {
    const uid = orgId(req);
    const isAdmin = req.user.role === 'admin' || req.user.role === 'super_admin';
    const result = isAdmin
      ? await run('DELETE FROM vehicle_catalog_entries WHERE id = ?', [req.params.id])
      : await run('DELETE FROM vehicle_catalog_entries WHERE id = ? AND user_id = ?', [req.params.id, uid]);
    if (!result.affectedRows) {
      return res.status(404).json({ error: 'Registro no encontrado' });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('vehicle-catalog DELETE error:', err);
    res.status(500).json({ error: 'No se pudo eliminar' });
  }
});

export default router;
