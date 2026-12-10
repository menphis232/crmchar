import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import { get, query, run } from '../db.js';
import { sendEmail } from '../utils/mailer.js';
import { normalizeMxPhone, clienteInternalEmail, isInternalClientEmail, whatsappMeUrl } from '../utils/phone.js';
import { getFrontendBase } from '../utils/frontend-url.js';
import {
  dealTypeForRole, mapDealStageToSolicitudStatus, mapInquiryStatus, mapSolicitudStatus, templateCategoryForRole,
  firstStageForGestor,
} from './stages.js';

const DEFAULT_TEMPLATES = {
  tramite: [
    { name: 'Confirmación de solicitud', content: 'Hola {{nombre}}, recibimos tu solicitud de {{titulo}}. Te contactaremos en breve.' },
    { name: 'Documentos faltantes', content: 'Hola {{nombre}}, para continuar con tu trámite necesitamos los siguientes documentos...' },
    { name: 'Trámite completado', content: 'Hola {{nombre}}, tu trámite ha sido completado exitosamente. ¡Gracias por confiar en nosotros!' },
  ],
  venta: [
    { name: 'Primera respuesta', content: 'Hola {{nombre}}, gracias por tu interés en el {{titulo}}. ¿Te gustaría agendar una visita?' },
    { name: 'Invitación a prueba', content: 'Hola {{nombre}}, el vehículo está disponible. ¿Qué día te conviene venir a verlo?' },
    { name: 'Propuesta de precio', content: 'Hola {{nombre}}, te comparto la propuesta para el {{titulo}}. Quedo atento a tus comentarios.' },
  ],
};

async function copyVehiclesFromSameEmail(contact) {
  if (!contact?.id || !contact.email || !contact.user_id) return;
  try {
    const rows = await query(
      `SELECT cv.plate, cv.make, cv.model, cv.year, cv.state, cv.engomado_color,
              cv.vehicle_notes, cv.insurance_expiry, cv.tenencia_2026, cv.tenencia_year
       FROM contact_vehicles cv
       JOIN contacts c ON c.id = cv.contact_id
       WHERE LOWER(c.email) = LOWER(?) AND c.id <> ?`,
      [contact.email, contact.id],
    );
    if (!rows.length) return;

    const existing = await query(
      'SELECT plate FROM contact_vehicles WHERE contact_id = ?',
      [contact.id],
    );
    const plates = new Set(existing.map((row) => String(row.plate || '').toUpperCase()));

    for (const vehicle of rows) {
      const plate = String(vehicle.plate || '').toUpperCase();
      if (!plate || plates.has(plate)) continue;
      plates.add(plate);
      await run(
        `INSERT INTO contact_vehicles (
           id, contact_id, user_id, plate, make, model, year, state, engomado_color,
           vehicle_notes, insurance_expiry, tenencia_2026, tenencia_year
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          uuid(), contact.id, contact.user_id, plate,
          vehicle.make, vehicle.model, vehicle.year, vehicle.state, vehicle.engomado_color,
          vehicle.vehicle_notes, vehicle.insurance_expiry, vehicle.tenencia_2026, vehicle.tenencia_year,
        ],
      );
    }
  } catch (err) {
    console.error('copyVehiclesFromSameEmail:', err);
  }
}

/** Usuario cliente principal de una empresa (o el mismo si no es subusuario). */
export function empresaPrincipalUserId(user) {
  return user?.parent_id || user?.id || null;
}

export function isEmpresaSubuser(user) {
  return !!(user?.parent_id && user?.role === 'cliente');
}

export async function ensureClientVehicleContacts(user) {
  const principalId = empresaPrincipalUserId(user);
  const email = String(user?.email || '').trim().toLowerCase();
  const phone = normalizeMxPhone(user?.phone);

  // Empresa moral: contactos ligados al usuario principal
  if (principalId) {
    const byEmpresa = await query(
      `SELECT id, user_id FROM contacts
       WHERE empresa_user_id = ? OR (person_type = 'moral' AND empresa_user_id = ?)`,
      [principalId, principalId],
    ).catch(() => []);
    if (byEmpresa?.length) return byEmpresa;
  }

  let contacts = [];
  if (email && !isInternalClientEmail(email)) {
    contacts = await query(
      'SELECT id, user_id FROM contacts WHERE LOWER(email) = LOWER(?)',
      [email],
    );
  }
  if (!contacts.length && phone) {
    contacts = await query(
      `SELECT id, user_id FROM contacts
       WHERE REPLACE(REPLACE(REPLACE(IFNULL(phone,''),' ',''),'-',''),'+','') = ?
          OR RIGHT(REPLACE(REPLACE(REPLACE(IFNULL(phone,''),' ',''),'-',''),'+',''), 10) = ?`,
      [phone, phone.slice(-10)],
    );
  }
  if (contacts.length) return contacts;

  const userRow = user?.id
    ? await get('SELECT id, name, phone, email FROM users WHERE id = ?', [user.id])
    : null;
  const ownerId = userRow?.id || user?.id;
  if (!ownerId) return [];

  const id = uuid();
  const name = String(userRow?.name || user?.name || 'Cliente').trim() || 'Cliente';
  const contactEmail = email && !isInternalClientEmail(email) ? email : (userRow?.email && !isInternalClientEmail(userRow.email) ? userRow.email : null);
  await run(
    `INSERT INTO contacts (id, user_id, pipeline, name, email, phone, source, person_type, empresa_user_id)
     VALUES (?, ?, 'tramite', ?, ?, ?, 'perfil_cliente', 'fisica', NULL)`,
    [id, ownerId, name, contactEmail, userRow?.phone || phone || null],
  );

  return [{ id, user_id: ownerId }];
}

export async function findOrCreateContact(userId, { name, email, phone, whatsapp, source = 'directorio', pipeline = 'tramite' }) {
  const pipe = pipeline === 'venta' ? 'venta' : 'tramite';
  const cleanPhone = phone ? (normalizeMxPhone(phone) || String(phone).replace(/\D/g, '') || null) : null;
  const cleanWhatsapp = whatsapp
    ? (normalizeMxPhone(whatsapp) || String(whatsapp).replace(/\D/g, '') || whatsapp.trim() || null)
    : cleanPhone;
  const digitsExpr = `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(IFNULL(%s,''),' ',''),'-',''),'+',''),'(',''),')','')`;
  let existing = null;
  if (email) {
    existing = await get(
      'SELECT * FROM contacts WHERE user_id = ? AND email = ? AND pipeline = ? LIMIT 1',
      [userId, email.toLowerCase(), pipe],
    );
  }
  if (!existing && cleanPhone) {
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
    existing = await get(
      `SELECT * FROM contacts
       WHERE user_id = ? AND pipeline = ?
         AND (
           phone = ?
           OR whatsapp = ?
           OR ${digitsExpr.replace('%s', 'phone')} = ?
           OR ${digitsExpr.replace('%s', 'whatsapp')} = ?
           OR RIGHT(${digitsExpr.replace('%s', 'phone')}, 10) = ?
           OR RIGHT(${digitsExpr.replace('%s', 'whatsapp')}, 10) = ?
         )
       ORDER BY created_at ASC
       LIMIT 1`,
      [userId, pipe, cleanPhone, cleanPhone, cleanPhone, cleanPhone, last10, last10],
    );
    // Mismo teléfono pero otro correo = otro cliente (no reutilizar el contacto viejo).
    // Si no, el trámite queda en el email anterior y el panel del nuevo usuario no lo ve.
    if (
      existing
      && email
      && existing.email
      && existing.email.toLowerCase() !== email.toLowerCase()
    ) {
      existing = null;
    }
  }

  if (existing) {
    // Sincroniza el contacto con los datos más recientes de esta interacción,
    // para evitar que el CRM muestre el nombre/datos de un contacto previo
    // distinto al que realmente escribió ahora (mismo email/teléfono reutilizado).
    const sets = [];
    const params = [];
    const trimmedName = name?.trim();
    if (trimmedName && trimmedName !== existing.name) {
      sets.push('name = ?');
      params.push(trimmedName);
    }
    if (email && (!existing.email || existing.email.toLowerCase() !== email.toLowerCase())) {
      sets.push('email = ?');
      params.push(email.toLowerCase());
    }
    if (cleanPhone && (!existing.phone || String(existing.phone).replace(/\D/g, '') !== cleanPhone)) {
      sets.push('phone = ?');
      params.push(cleanPhone);
    }
    if (cleanWhatsapp && (!existing.whatsapp || String(existing.whatsapp).replace(/\D/g, '') !== String(cleanWhatsapp).replace(/\D/g, ''))) {
      sets.push('whatsapp = ?');
      params.push(cleanWhatsapp);
    }
    if (sets.length) {
      params.push(existing.id);
      await run(`UPDATE contacts SET ${sets.join(', ')} WHERE id = ?`, params);
      return get('SELECT * FROM contacts WHERE id = ?', [existing.id]);
    }
    return existing;
  }

  const id = uuid();
  await run(
    `INSERT INTO contacts (id, user_id, pipeline, name, email, phone, whatsapp, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, userId, pipe, name, email?.toLowerCase() || null, cleanPhone, cleanWhatsapp, source],
  );
  const created = await get('SELECT * FROM contacts WHERE id = ?', [id]);
  await copyVehiclesFromSameEmail(created);
  return created;
}

export async function ensureDefaultTemplates(userId, role) {
  const category = templateCategoryForRole(role);
  const count = await get(
    'SELECT COUNT(*) as c FROM message_templates WHERE user_id = ? AND template_category = ?',
    [userId, category],
  );
  if (count.c > 0) return;

  for (const t of DEFAULT_TEMPLATES[category]) {
    await run(
      'INSERT INTO message_templates (id, user_id, name, content, template_category) VALUES (?, ?, ?, ?, ?)',
      [uuid(), userId, t.name, t.content, category],
    );
  }
}

export async function createDealFromSolicitud(solicitud, gestorUserId, extra = {}) {
  const contact = await findOrCreateContact(gestorUserId, {
    name: solicitud.client_name || solicitud.clientName,
    email: solicitud.client_email || extra.clientEmail,
    phone: solicitud.client_phone || extra.clientPhone,
    source: 'directorio',
    pipeline: 'tramite',
  });

  const dealId = uuid();
  const userRow = await get('SELECT crm_stages FROM users WHERE id = ?', [gestorUserId]);
  const initialStage = firstStageForGestor(userRow?.crm_stages);
  const title = solicitud.service_name || solicitud.serviceName || 'Trámite vehicular';
  const estimatedValue = extra.estimatedValue || 0;

  const gestor = await get('SELECT id FROM gestores WHERE user_id = ?', [gestorUserId]);
  let gestorServiceId = null;
  if (gestor?.id && title) {
    const svc = await get(
      'SELECT id FROM gestor_services WHERE gestor_id = ? AND TRIM(name) = TRIM(?) LIMIT 1',
      [gestor.id, title],
    );
    gestorServiceId = svc?.id || null;
  }
  
  const crypto = await import('crypto');
  const trackingCode = crypto.randomBytes(4).toString('hex').toUpperCase();

  await run(
    `INSERT INTO crm_deals (id, user_id, contact_id, deal_type, title, stage, ref_type, ref_id, tracking_code, stage_changed_at, estimated_value, client_message, gestor_service_id)
     VALUES (?, ?, ?, 'tramite', ?, ?, 'solicitud', ?, ?, NOW(), ?, ?, ?)`,
    [dealId, gestorUserId, contact.id, title, initialStage, solicitud.id, trackingCode, estimatedValue, extra.clientMessage || null, gestorServiceId],
  );

  console.log(`[SIMULACIÓN CORREO] Enviando email a ${contact.email} con el código de seguimiento: ${trackingCode}`);

  try {
    await run('UPDATE solicitudes SET deal_id = ? WHERE id = ?', [dealId, solicitud.id]);
  } catch {
    // deal_id column may not exist on older schemas until migration alters table
  }

  await run(
    `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content)
     VALUES (?, ?, ?, 'note', ?)`,
    [uuid(), dealId, gestorUserId, `Solicitud recibida: ${title}`],
  );

  await applyContactPeritoToDeal(dealId, contact.id, gestorUserId);

  return dealId;
}

export async function createDealFromInquiry(inquiry, dealerUserId) {
  const contact = await findOrCreateContact(dealerUserId, {
    name: inquiry.client_name || inquiry.clientName,
    email: inquiry.client_email || inquiry.clientEmail,
    phone: inquiry.client_phone || inquiry.clientPhone,
    source: 'catalogo_autos',
    pipeline: 'venta',
  });

  const dealId = uuid();
  const stage = mapInquiryStatus(inquiry.status);
  const title = inquiry.make && inquiry.model
    ? `${inquiry.make} ${inquiry.model}`
    : 'Consulta de vehículo';

  await run(
    `INSERT INTO crm_deals (id, user_id, contact_id, deal_type, title, stage, ref_type, ref_id, auto_id, stage_changed_at)
     VALUES (?, ?, ?, 'venta_auto', ?, ?, 'auto_inquiry', ?, ?, NOW())`,
    [dealId, dealerUserId, contact.id, title, stage, inquiry.id, inquiry.auto_id || inquiry.autoId],
  );

  try {
    await run('UPDATE auto_inquiries SET deal_id = ? WHERE id = ?', [dealId, inquiry.id]);
  } catch { /* column optional until migration */ }

  const msg = inquiry.message || '';
  await run(
    `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content)
     VALUES (?, ?, ?, 'message', ?)`,
    [uuid(), dealId, dealerUserId, msg],
  );

  return dealId;
}

export async function createManualVentaDeal(dealerUserId, data) {
  const {
    clientName,
    clientEmail,
    clientPhone,
    title,
    autoId,
    message,
    estimatedValue,
    stage = 'lead_nuevo',
  } = data;

  const contact = await findOrCreateContact(dealerUserId, {
    name: clientName.trim(),
    email: clientEmail?.trim() || null,
    phone: clientPhone?.trim() || null,
    source: 'manual',
    pipeline: 'venta',
  });

  let dealTitle = title?.trim() || '';
  let auto_id = autoId || null;
  let estValue = Number(estimatedValue) || 0;

  if (auto_id) {
    const auto = await get(
      'SELECT id, make, model, year, price, special_price FROM autos WHERE id = ? AND user_id = ?',
      [auto_id, dealerUserId],
    );
    if (!auto) throw new Error('Vehículo no encontrado en tu inventario');
    if (!dealTitle) dealTitle = `${auto.make} ${auto.model} ${auto.year}`;
    if (!estValue) estValue = Number(auto.special_price || auto.price || 0);
  }

  if (!dealTitle) dealTitle = 'Lead manual';

  const dealId = uuid();
  await run(
    `INSERT INTO crm_deals (id, user_id, contact_id, deal_type, title, stage, ref_type, ref_id, auto_id, stage_changed_at, estimated_value, client_message)
     VALUES (?, ?, ?, 'venta_auto', ?, ?, NULL, NULL, ?, NOW(), ?, ?)`,
    [dealId, dealerUserId, contact.id, dealTitle, stage, auto_id, estValue, message?.trim() || null],
  );

  await run(
    `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content)
     VALUES (?, ?, ?, 'note', ?)`,
    [uuid(), dealId, dealerUserId, 'Lead registrado manualmente'],
  );

  if (message?.trim()) {
    await run(
      `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content)
       VALUES (?, ?, ?, 'message', ?)`,
      [uuid(), dealId, dealerUserId, message.trim()],
    );
  }

  return dealId;
}

function clientPortalUrl() {
  return `${getFrontendBase()}/login/cliente`;
}

function accessPlainText({ clientName, gestorName, serviceName, login, password }) {
  const lines = [
    `Hola ${clientName}, tu gestor ${gestorName || 'asignado'} registró tu trámite${serviceName ? ` de ${serviceName}` : ''}.`,
    `Usuario: ${login}`,
  ];
  if (password) lines.push(`Contraseña: ${password}`);
  lines.push(`Entra aquí: ${clientPortalUrl()}`);
  return lines.join('\n');
}

function accessPayload({ userId, created, login, password, phone, email, gestorUserId, clientName, gestorName, serviceName, emailed }) {
  const text = accessPlainText({ clientName, gestorName, serviceName, login, password });
  return {
    created,
    userId,
    login,
    password: password || null,
    phone: phone || null,
    email: email || null,
    emailed: !!emailed,
    whatsappUrl: phone ? whatsappMeUrl(phone, text) : null,
  };
}

export async function ensureClientUser({
  clientName, clientEmail, clientPhone, gestorUserId, gestorName, serviceName,
  resetPassword = false, profileType = null, parentId = null,
}) {
  const email = clientEmail?.trim().toLowerCase() || '';
  const phone = normalizeMxPhone(clientPhone);
  if (!email && !phone) return null;
  if (email && isInternalClientEmail(email)) return null;

  const name = clientName?.trim() || 'Cliente';
  const pt = ['fisica', 'moral', 'moral_sub'].includes(String(profileType || '').toLowerCase())
    ? String(profileType).toLowerCase()
    : null;
  let existing = null;
  if (email) existing = await get('SELECT id, email, phone, name, role, profile_type, parent_id FROM users WHERE email = ?', [email]);
  if (existing && existing.role !== 'cliente') {
    throw new Error('Ese correo ya pertenece a otra cuenta del sistema');
  }
  if (!existing && phone) {
    existing = await get("SELECT id, email, phone, name, profile_type, parent_id FROM users WHERE role = 'cliente' AND phone = ?", [phone]);
  }

  if (existing) {
    if (phone) {
      const taken = await get(
        "SELECT id FROM users WHERE role = 'cliente' AND phone = ? AND id != ?",
        [phone, existing.id],
      );
      if (!taken) await run('UPDATE users SET phone = ? WHERE id = ?', [phone, existing.id]);
    }
    if (pt && existing.profile_type !== pt) {
      await run('UPDATE users SET profile_type = ? WHERE id = ?', [pt, existing.id]);
    }
    let password = null;
    if (resetPassword) {
      password = crypto.randomBytes(4).toString('hex');
      await run('UPDATE users SET password_hash = ? WHERE id = ?', [bcrypt.hashSync(password, 10), existing.id]);
    }
    const login = isInternalClientEmail(existing.email) ? (phone || existing.phone) : existing.email;
    let emailed = false;
    if (password && email && !isInternalClientEmail(email)) {
      emailed = await sendClientAccessEmail({
        email, clientName: name, gestorName, serviceName, login, password, gestorUserId,
      });
    }
    return accessPayload({
      userId: existing.id,
      created: false,
      login,
      password,
      phone: phone || normalizeMxPhone(existing.phone),
      email: isInternalClientEmail(existing.email) ? null : existing.email,
      gestorUserId,
      clientName: name,
      gestorName,
      serviceName,
      emailed,
    });
  }

  const password = crypto.randomBytes(4).toString('hex');
  const userId = uuid();
  const loginEmail = email || clienteInternalEmail(phone);
  const login = email || phone;
  await run(
    `INSERT INTO users (id, parent_id, email, phone, password_hash, role, name, status, registration_source, profile_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'gestor', ?)`,
    [userId, parentId || null, loginEmail, phone, bcrypt.hashSync(password, 10), 'cliente', name, 'active', pt],
  );

  let emailed = false;
  if (email) {
    emailed = await sendClientAccessEmail({
      email, clientName: name, gestorName, serviceName, login, password, gestorUserId,
    });
  }

  return accessPayload({
    userId,
    created: true,
    login,
    password,
    phone,
    email: email || null,
    gestorUserId,
    clientName: name,
    gestorName,
    serviceName,
    emailed,
  });
}

async function sendClientAccessEmail({ email, clientName, gestorName, serviceName, login, password, gestorUserId }) {
  const tramiteLabel = serviceName || 'Trámite vehicular';
  const html = `
    <h2 style="color: #ffffff; font-size: 20px; font-weight: 500;">Hola ${clientName},</h2>
    <p style="color: #a0aec0; font-size: 15px; line-height: 1.6;">Tu gestor <strong>${gestorName || 'asignado'}</strong> registró tu trámite de <strong>${tramiteLabel}</strong> en nuestra plataforma.</p>
    <p style="color: #a0aec0; font-size: 15px; line-height: 1.6;">Te hemos creado una cuenta para que puedas hacer seguimiento, chatear con tu gestor y subir documentos.</p>
    <div style="background-color: #0f1117; border: 1px dashed #c8a94a; border-radius: 8px; padding: 20px; margin: 30px 0;">
      <p style="color: #a0aec0; font-size: 13px; margin: 0 0 10px 0; text-transform: uppercase; letter-spacing: 1px;">Tus credenciales de acceso:</p>
      <ul style="color: #c8a94a; font-size: 16px; margin: 0; padding-left: 20px;">
        <li style="margin-bottom: 5px;"><strong>Usuario:</strong> <span style="color: #ffffff;">${login}</span></li>
        <li><strong>Contraseña provisional:</strong> <span style="color: #ffffff;">${password}</span></li>
      </ul>
    </div>
    <p style="color: #a0aec0; font-size: 14px; text-align: center;"><a href="${clientPortalUrl()}" style="color:#c8a94a;">Entrar al portal</a></p>
  `;
  try {
    await sendEmail(email, 'Tu cuenta ha sido creada - Seguimiento de trámite', accessPlainText({
      clientName, gestorName, serviceName, login, password,
    }), html, gestorUserId);
    return true;
  } catch (e) {
    console.error('Error enviando correo de bienvenida al cliente:', e);
    return false;
  }
}

export async function createManualTramiteDeal(gestorUserId, data) {
  const {
    clientName,
    clientEmail,
    clientPhone,
    title,
    serviceName,
    location,
    message,
    estimatedValue,
    vehicleId = null,
    contactId = null,
    stage = 'nuevo',
  } = data;

  const gestor = await get('SELECT id, name FROM gestores WHERE user_id = ?', [gestorUserId]);
  if (!gestor) throw new Error('Perfil de gestor no encontrado');

  let dealTitle = title?.trim() || serviceName?.trim() || '';
  let estValue = Number(estimatedValue) || 0;
  let gestorServiceId = null;

  if (serviceName?.trim()) {
    const service = await get(
      'SELECT id, name, price FROM gestor_services WHERE gestor_id = ? AND name = ? LIMIT 1',
      [gestor.id, serviceName.trim()],
    );
    if (!service) throw new Error('Servicio no encontrado en tu catálogo');
    gestorServiceId = service.id;
    if (!dealTitle) dealTitle = service.name;
    if (!estValue) estValue = Number(service.price || 0);
  } else if (dealTitle) {
    // Título libre: si coincide con un servicio del catálogo, conserva el link (foto/docs).
    const byTitle = await get(
      'SELECT id, name, price FROM gestor_services WHERE gestor_id = ? AND TRIM(name) = TRIM(?) LIMIT 1',
      [gestor.id, dealTitle],
    );
    if (byTitle) {
      gestorServiceId = byTitle.id;
      if (!estValue) estValue = Number(byTitle.price || 0);
    }
  }

  if (!dealTitle) dealTitle = 'Trámite manual';

  const cleanPhone = clientPhone?.trim() ? normalizeMxPhone(clientPhone) : null;
  if (clientPhone?.trim() && !cleanPhone) {
    throw new Error('Teléfono inválido. Usa 10 dígitos de México o número internacional con lada (ej. +1 312 555 0100)');
  }

  const clientAccess = await ensureClientUser({
    clientName: clientName.trim(),
    clientEmail,
    clientPhone: cleanPhone,
    gestorUserId,
    gestorName: gestor.name,
    serviceName: dealTitle,
  });

  let contact = null;
  if (contactId) {
    contact = await get(
      `SELECT id, name, email, phone FROM contacts
       WHERE id = ? AND user_id = ? AND pipeline = 'tramite'`,
      [contactId, gestorUserId],
    );
    if (!contact) throw new Error('Contacto no encontrado');
    // Actualiza datos básicos si el gestor los cambió en el formulario
    const nextName = clientName.trim() || contact.name;
    const nextEmail = clientEmail?.trim()?.toLowerCase() || contact.email || null;
    const nextPhone = cleanPhone || clientPhone?.trim() || contact.phone || null;
    await run(
      'UPDATE contacts SET name = ?, email = ?, phone = ?, updated_at = NOW() WHERE id = ? AND user_id = ?',
      [nextName, nextEmail, nextPhone, contact.id, gestorUserId],
    );
    contact = { ...contact, name: nextName, email: nextEmail, phone: nextPhone };
  } else {
    contact = await findOrCreateContact(gestorUserId, {
      name: clientName.trim(),
      email: clientEmail?.trim() || null,
      phone: cleanPhone || clientPhone?.trim() || null,
      source: 'manual',
      pipeline: 'tramite',
    });
  }

  const solicitudId = uuid();
  const solStatus = mapDealStageToSolicitudStatus(stage);
  await run(
    `INSERT INTO solicitudes (id, gestor_id, client_name, service_name, location, client_email, client_phone, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      solicitudId, gestor.id, clientName.trim(), dealTitle,
      location?.trim() || null,
      clientEmail?.trim()?.toLowerCase() || null,
      cleanPhone || clientPhone?.trim() || null,
      solStatus,
    ],
  );

  let resolvedVehicleId = null;
  if (vehicleId) {
    const vehicle = await get(
      'SELECT id FROM contact_vehicles WHERE id = ? AND contact_id = ? AND user_id = ?',
      [vehicleId, contact.id, gestorUserId],
    );
    if (!vehicle) throw new Error('Vehículo no válido para este cliente');
    resolvedVehicleId = vehicle.id;
  }

  const dealId = uuid();
  const trackingCode = crypto.randomBytes(4).toString('hex').toUpperCase();
  await run(
    `INSERT INTO crm_deals (id, user_id, contact_id, vehicle_id, deal_type, title, stage, ref_type, ref_id, tracking_code, stage_changed_at, estimated_value, client_message, gestor_service_id)
     VALUES (?, ?, ?, ?, 'tramite', ?, ?, 'solicitud', ?, ?, NOW(), ?, ?, ?)`,
    [dealId, gestorUserId, contact.id, resolvedVehicleId, dealTitle, stage, solicitudId, trackingCode, estValue, message?.trim() || null, gestorServiceId],
  );

  try {
    await run('UPDATE solicitudes SET deal_id = ? WHERE id = ?', [dealId, solicitudId]);
  } catch { /* column optional until migration */ }

  await run(
    `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content)
     VALUES (?, ?, ?, 'note', ?)`,
    [uuid(), dealId, gestorUserId, 'Trámite registrado manualmente'],
  );

  await applyContactPeritoToDeal(dealId, contact.id, gestorUserId);

  if (message?.trim()) {
    await run(
      `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content)
       VALUES (?, ?, ?, 'message', ?)`,
      [uuid(), dealId, gestorUserId, message.trim()],
    );
  }

  return { dealId, clientAccess };
}

export function contactRow(row) {
  if (!row) return null;
  const regSource = row.client_registration_source || row.registration_source || null;
  const userCreatedAt = row.client_user_created_at || null;
  let registrationLabel = null;
  if (regSource === 'self') {
    const createdMs = userCreatedAt ? new Date(userCreatedAt).getTime() : 0;
    const isNew = createdMs && (Date.now() - createdMs) < 14 * 24 * 60 * 60 * 1000;
    registrationLabel = isNew ? 'Usuario nuevo' : 'Registro propio';
  }
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    whatsapp: row.whatsapp,
    source: row.source,
    notes: row.notes,
    residenceState: row.residence_state,
    personType: row.person_type || 'fisica',
    rfc: row.rfc || null,
    razonSocial: row.razon_social || null,
    fiscalStreet: row.fiscal_street || null,
    fiscalExtNumber: row.fiscal_ext_number || null,
    fiscalIntNumber: row.fiscal_int_number || null,
    fiscalColony: row.fiscal_colony || null,
    fiscalZip: row.fiscal_zip || null,
    fiscalCity: row.fiscal_city || null,
    fiscalCountry: row.fiscal_country || null,
    accountHolder: row.account_holder || null,
    jobTitle: row.job_title || null,
    empresaUserId: row.empresa_user_id || null,
    peritoId: row.perito_id || null,
    peritoName: row.perito_name || null,
    peritoAssignedAt: row.perito_assigned_at || null,
    vehicleCount: row.vehicleCount != null ? Number(row.vehicleCount) : undefined,
    plates: row.plates || undefined,
    createdAt: row.created_at,
    registrationSource: regSource,
    registrationLabel,
    clientUserCreatedAt: userCreatedAt,
  };
}

/** Aplica el perito del contacto a un trámite concreto. */
export async function applyContactPeritoToDeal(dealId, contactId, gestorUserId) {
  if (!dealId || !contactId || !gestorUserId) return;
  const contact = await get(
    'SELECT perito_id FROM contacts WHERE id = ? AND user_id = ?',
    [contactId, gestorUserId],
  );
  if (!contact?.perito_id) return;
  await run(
    `UPDATE crm_deals
     SET perito_id = ?, perito_assigned_at = NOW(),
         perito_stage = COALESCE(perito_stage, 'tramite'),
         perito_poliza_status = COALESCE(perito_poliza_status, 'pendiente'),
         updated_at = NOW()
     WHERE id = ? AND user_id = ? AND deal_type = 'tramite'`,
    [contact.perito_id, dealId, gestorUserId],
  );
}

/** Sincroniza el perito del cliente a todos sus trámites. */
export async function syncContactPeritoToDeals(contactId, gestorUserId, peritoId) {
  if (!contactId || !gestorUserId) return;
  if (peritoId) {
    await run(
      `UPDATE crm_deals
       SET perito_id = ?, perito_assigned_at = NOW(),
           perito_stage = COALESCE(perito_stage, 'tramite'),
           perito_poliza_status = COALESCE(perito_poliza_status, 'pendiente'),
           perito_completed_at = NULL,
           updated_at = NOW()
       WHERE contact_id = ? AND user_id = ? AND deal_type = 'tramite'`,
      [peritoId, contactId, gestorUserId],
    );
  } else {
    await run(
      `UPDATE crm_deals
       SET perito_id = NULL, perito_assigned_at = NULL, perito_stage = NULL,
           perito_poliza_status = 'pendiente', perito_completed_at = NULL,
           updated_at = NOW()
       WHERE contact_id = ? AND user_id = ? AND deal_type = 'tramite'`,
      [contactId, gestorUserId],
    );
  }
}

/** Fragmento SELECT + JOIN para placa/MMY del vehículo del trámite (d.* ya trae vehicle_id). */
export const DEAL_VEHICLE_SELECT = `
  cv.plate AS vehicle_plate,
  cv.make AS vehicle_make,
  cv.model AS vehicle_model,
  cv.year AS vehicle_year,
  cv.vehicle_type AS vehicle_type,
  cv.state AS vehicle_state,
  cv.engomado_color AS vehicle_engomado
`;

export const DEAL_VEHICLE_JOIN = `
  LEFT JOIN contact_vehicles cv ON cv.id = d.vehicle_id
`;

export function vehicleLabelFromRow(row) {
  const plate = row.vehicle_plate || null;
  const parts = [row.vehicle_make, row.vehicle_model, row.vehicle_year].filter((x) => x != null && x !== '');
  const mmy = parts.join(' ');
  const typePrefix = String(row.vehicle_type || row.vehicleType || '').toLowerCase() === 'moto' ? 'Moto · ' : '';
  if (plate && mmy) return `${typePrefix}${plate} · ${mmy}`;
  if (plate) return `${typePrefix}${plate}`;
  if (mmy) return `${typePrefix}${mmy}`.trim() || null;
  return null;
}

export function dealRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    dealType: row.deal_type,
    title: row.title,
    stage: row.stage,
    estimatedValue: Number(row.estimated_value || 0),
    internalNotes: row.internal_notes,
    refType: row.ref_type,
    refId: row.ref_id,
    autoId: row.auto_id,
    stageChangedAt: row.stage_changed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    contact: row.contact_name ? {
      id: row.contact_id,
      name: row.contact_name,
      email: row.contact_email,
      phone: row.contact_phone,
      whatsapp: row.contact_whatsapp,
    } : undefined,
    clientMessage: row.client_message,
    clientReply: row.client_reply,
    make: row.make,
    model: row.model,
    vehicleId: row.vehicle_id || null,
    vehiclePlate: row.vehicle_plate || null,
    vehicleMake: row.vehicle_make || null,
    vehicleModel: row.vehicle_model || null,
    vehicleYear: row.vehicle_year != null ? Number(row.vehicle_year) : null,
    vehicleState: row.vehicle_state || null,
    vehicleEngomado: row.vehicle_engomado || null,
    vehicleLabel: vehicleLabelFromRow(row),
    daysInStage: row.days_in_stage != null ? Number(row.days_in_stage) : 0,
    lostReason: row.lost_reason,
    firstResponseAt: row.first_response_at,
    contactId: row.contact_id,
    downPayment: Number(row.down_payment || 0),
    tradeInValue: Number(row.trade_in_value || 0),
    termMonths: Number(row.term_months || 0),
    trackingCode: row.tracking_code,
    paymentStatus: row.payment_status,
    paymentSessionId: row.payment_session_id,
    assignedTo: row.assigned_to || null,
    assignedToName: row.assigned_to_name || null,
    assignedAt: row.assigned_at || null,
    closedBy: row.closed_by || null,
    closedByName: row.closed_by_name || null,
    peritoId: row.perito_id || null,
    peritoName: row.perito_name || null,
    peritoStage: row.perito_stage || null,
    peritoPolizaStatus: row.perito_poliza_status || 'pendiente',
    peritoServiceCost: row.perito_service_cost != null ? Number(row.perito_service_cost) : null,
    peritoServicePaid: row.perito_service_paid === 'pagado' ? 'pagado' : 'pendiente',
    peritoServiceReceiptUrl: row.perito_service_receipt_url || null,
    peritoServiceReceiptName: row.perito_service_receipt_name || null,
    peritoAssignedAt: row.perito_assigned_at || null,
    peritoCompletedAt: row.perito_completed_at || null,
    procedureState: row.procedure_state || null,
    procedureHolderName: row.procedure_holder_name || null,
  };
}

export function taskRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    dealId: row.deal_id,
    title: row.title,
    dueAt: row.due_at,
    completed: !!row.completed,
    createdAt: row.created_at,
    dealTitle: row.deal_title,
    contactName: row.contact_name,
  };
}

export async function markFirstResponse(dealId) {
  await run(
    'UPDATE crm_deals SET first_response_at = NOW() WHERE id = ? AND first_response_at IS NULL',
    [dealId],
  );
}

export async function getDealTypeForUser(userId, role) {
  return dealTypeForRole(role);
}
