import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { PassThrough } from 'stream';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { get, query, run } from '../db.js';
import { callAIProvider } from '../utils/ai_helper.js';
import { authRequired, requireRole, signToken } from '../middleware/auth.js';
import { requireActiveSubscription } from '../middleware/subscription.js';
import { processStageChangeAutomations } from '../services/automation.js';
import {
  contactRow, dealRow, ensureDefaultTemplates, markFirstResponse, taskRow,
  createManualVentaDeal, createManualTramiteDeal, findOrCreateContact, ensureClientUser,
  DEAL_VEHICLE_SELECT, DEAL_VEHICLE_JOIN, syncContactPeritoToDeals,
} from '../crm/helpers.js';
import {
  dealTypeForRole, initialStageForRole, LOST_REASONS, mapDealStageToSolicitudStatus,
  pipelineForRole, mergeCrmStagesForSave, crmStagesArrayForRole,
  stagesForRole, stageLabelsForUser,
} from '../crm/stages.js';
import { generateQuotePdf } from '../crm/pdf-generator.js';
import {
  checklistFromTexts,
  getUserQuoteTemplates,
  mergeTemplateLists,
  parseChecklist,
  parseJsonArray,
  syncUserQuoteTemplates,
} from '../crm/quote-defaults.js';
import {
  ENGOMADO_COLORS,
  getVerificationInfo,
  normalizeNextVerificationDate,
  normalizeVerificationHologram,
  normalizeVehicleType,
  vehicleRowWithVerification,
} from '../crm/verification-utils.js';
import { emitChatMessage, emitUserNotification } from '../utils/socket-events.js';
import { isDealPaymentLocked, isPaidDealBackwardMoveBlocked } from '../crm/payment-stage.js';
import { isLostStageId } from '../crm/deal-status.js';
import { enabledManualPaymentMethodIds, resolvePaymentMethodLabel } from '../fin/payment-methods.js';
import { isUserOnline } from '../utils/presence.js';
import { finalizeDealPayment, resolvePaymentDate } from '../services/deal-payment.js';
import Stripe from 'stripe';
import {
  dealAccessFilter, contactAccessFilter, canAccessDeal, isConcesionariaStaff,
} from '../crm/deal-access.js';
import { PERITO_STAGE_LABELS, PERITO_SUCCESS_STAGE } from '../crm/perito-stages.js';
import { sanitizeMexicoState } from '../crm/mexico-states.js';
import { normalizeMxPhone, peritoInternalEmail, whatsappMeUrl, isInternalClientEmail } from '../utils/phone.js';
import { getFrontendBase } from '../utils/frontend-url.js';
import { sendEmail } from '../utils/mailer.js';
import { isTvmGestorSlug } from '../utils/tvm.js';

const crmDir = path.dirname(fileURLToPath(import.meta.url));
const quotesUploadDir = path.join(crmDir, '..', '..', 'uploads', 'quotes');

const router = Router();

async function findClientUserId(dealId) {
  const contact = await get(
    `SELECT c.email, c.phone, c.whatsapp, c.name
     FROM crm_deals d JOIN contacts c ON c.id = d.contact_id WHERE d.id = ?`,
    [dealId],
  );
  if (!contact) return null;
  const email = contact.email?.trim().toLowerCase();
  if (email) {
    const byEmail = await get("SELECT id FROM users WHERE role = 'cliente' AND email = ?", [email]);
    if (byEmail) return byEmail.id;
  }
  const phone = normalizeMxPhone(contact.phone || contact.whatsapp);
  if (!phone) return null;
  const byPhone = await get("SELECT id FROM users WHERE role = 'cliente' AND phone = ?", [phone]);
  return byPhone?.id || null;
}

async function notifyDealClient(dealId, { title, body }) {
  const clientUserId = await findClientUserId(dealId);
  if (!clientUserId) return false;
  const notifId = uuid();
  await run(
    `INSERT INTO notifications (id, user_id, type, title, body, ref_id) VALUES (?, ?, 'new_message', ?, ?, ?)`,
    [notifId, clientUserId, title, body, dealId],
  );
  emitUserNotification(clientUserId, {
    id: notifId,
    type: 'new_message',
    title,
    body,
    ref_id: dealId,
    is_read: 0,
    created_at: new Date().toISOString(),
  });
  return true;
}

function quotePdfBuffer(deal, quote, user) {
  const stream = new PassThrough();
  const chunks = [];
  stream.on('data', (chunk) => chunks.push(chunk));
  const done = new Promise((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
  return generateQuotePdf(deal, quote, user, stream).then(() => done);
}

async function loadDealForRequest(req, dealId, { dealType = null, select = '*' } = {}) {
  const access = dealAccessFilter(req.user);
  let sql = `SELECT ${select} FROM crm_deals WHERE id = ? AND user_id = ?`;
  const params = [dealId, req.orgId];
  if (dealType) {
    sql += ' AND deal_type = ?';
    params.push(dealType);
  }
  sql += access.sql;
  params.push(...access.params);
  return get(sql, params);
}

async function deleteDealCascade(dealId) {
  const deal = await get('SELECT id, ref_type, ref_id FROM crm_deals WHERE id = ?', [dealId]);
  const linkedTables = [
    'chat_messages',
    'deal_documents',
    'deal_invoices',
    'crm_activities',
    'crm_tasks',
    'crm_documents',
    'automation_executions',
    'perito_uploads',
    'perito_notes',
    'fin_transactions',
  ];
  for (const table of linkedTables) {
    await run(`DELETE FROM ${table} WHERE deal_id = ?`, [dealId]).catch(() => {});
  }
  await run('UPDATE gestor_reviews SET deal_id = NULL WHERE deal_id = ?', [dealId]).catch(() => {});
  // Borrar la solicitud/inquiry de origen para que el backfill de migrate no la recree.
  if (deal?.ref_type === 'solicitud' && deal.ref_id) {
    await run('DELETE FROM solicitudes WHERE id = ?', [deal.ref_id]).catch(() => {});
  } else {
    await run('UPDATE solicitudes SET deal_id = NULL WHERE deal_id = ?', [dealId]).catch(() => {});
  }
  if (deal?.ref_type === 'auto_inquiry' && deal.ref_id) {
    await run('DELETE FROM auto_inquiries WHERE id = ?', [deal.ref_id]).catch(() => {});
  } else {
    await run('UPDATE auto_inquiries SET deal_id = NULL WHERE deal_id = ?', [dealId]).catch(() => {});
  }
  await run('DELETE FROM notifications WHERE ref_id = ?', [dealId]).catch(() => {});
  await run('DELETE FROM crm_deals WHERE id = ?', [dealId]);
}

function crmRoles(req, res, next) {
  if (!['gestor', 'concesionaria'].includes(req.user?.role)) {
    return res.status(403).json({ error: 'No autorizado' });
  }
  req.orgId = req.user.parent_id || req.user.id;
  next();
}

router.use(authRequired, crmRoles, requireActiveSubscription);

// FASE 3.4: Notificaciones
router.get('/notifications', async (req, res) => {
  try {
    const notifs = await query(
      'SELECT id, type, title, body, is_read as isRead, ref_id as refId, created_at as createdAt FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50',
      [req.orgId]
    );
    res.json(notifs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener notificaciones' });
  }
});

router.patch('/notifications/:id/read', async (req, res) => {
  try {
    await run('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?', [req.params.id, req.orgId]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al marcar notificacion' });
  }
});

router.patch('/notifications/read-all', async (req, res) => {
  try {
    await run('UPDATE notifications SET is_read = 1 WHERE user_id = ?', [req.orgId]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al marcar todas las notificaciones' });
  }
});

router.get('/dashboard', async (req, res) => {
  try {
    const uid = req.orgId;
    const role = req.user.role;
    const dealType = dealTypeForRole(role);
    const userRow = await get('SELECT crm_stages FROM users WHERE id = ?', [uid]);
    const stages = stagesForRole(role, userRow?.crm_stages);
    const stageLabels = stageLabelsForUser(role, userRow?.crm_stages);
    const wonStage = role === 'gestor' ? 'completado' : 'vendido';
    const lostStage = 'perdido';

    await ensureDefaultTemplates(uid, role);

    const access = dealAccessFilter(req.user);
    const dealParams = (extra = []) => [uid, dealType, ...extra, ...access.params];

    const [total, active, won, lost, stalled, pipelineValue, newThisWeek, uncontacted, tasksOverdue, tasksToday, avgResponse] = await Promise.all([
      get(`SELECT COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ?${access.sql}`, dealParams()),
      get(`SELECT COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ? AND stage NOT IN (?, ?)${access.sql}`,
        dealParams([wonStage, lostStage])),
      get(`SELECT COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ? AND stage = ?${access.sql}`, dealParams([wonStage])),
      get(`SELECT COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ? AND stage = ?${access.sql}`, dealParams([lostStage])),
      get(`SELECT COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ?
           AND stage NOT IN (?, ?) AND stage_changed_at < DATE_SUB(NOW(), INTERVAL 2 DAY)${access.sql}`,
        dealParams([wonStage, lostStage])),
      get(`SELECT COALESCE(SUM(estimated_value), 0) as v FROM crm_deals
           WHERE user_id = ? AND deal_type = ? AND stage NOT IN (?, ?)${access.sql}`,
        dealParams([wonStage, lostStage])),
      get(`SELECT COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ?
           AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)${access.sql}`,
        dealParams()),
      get(`SELECT COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ?
           AND stage NOT IN (?, ?) AND first_response_at IS NULL${access.sql}`,
        dealParams([wonStage, lostStage])),
      get(`SELECT COUNT(*) as c FROM crm_tasks t
           JOIN crm_deals d ON d.id = t.deal_id
           WHERE t.user_id = ? AND t.completed = 0 AND t.due_at < NOW()${access.sql}`, [uid, ...access.params]),
      get(`SELECT COUNT(*) as c FROM crm_tasks t
           JOIN crm_deals d ON d.id = t.deal_id
           WHERE t.user_id = ? AND t.completed = 0 AND DATE(t.due_at) = CURDATE()${access.sql}`, [uid, ...access.params]),
      get(`SELECT AVG(TIMESTAMPDIFF(HOUR, created_at, first_response_at)) as h
           FROM crm_deals WHERE user_id = ? AND deal_type = ? AND first_response_at IS NOT NULL${access.sql}`,
        dealParams()),
    ]);

    const byStage = {};
    for (const s of stages) byStage[s] = 0;
    const stageRows = await query(
      `SELECT stage, COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ?${access.sql} GROUP BY stage`,
      dealParams(),
    );
    for (const row of stageRows) {
      byStage[row.stage] = row.c;
    }

    const totalCount = total.c || 0;
    const wonCount = won.c || 0;
    const conversionRate = totalCount > 0 ? Math.round((wonCount / totalCount) * 100) : 0;

    res.json({
      totals: {
        total: totalCount,
        active: active.c || 0,
        won: wonCount,
        lost: lost.c || 0,
        stalled: stalled.c || 0,
        pipelineValue: Number(pipelineValue.v || 0),
        newThisWeek: newThisWeek.c || 0,
        conversionRate,
        uncontacted: uncontacted.c || 0,
        tasksOverdue: tasksOverdue.c || 0,
        tasksDueToday: tasksToday.c || 0,
        avgFirstResponseHours: avgResponse.h ? Math.round(Number(avgResponse.h)) : null,
      },
      byStage,
      stages,
      stageLabels,
      lostReasons: LOST_REASONS,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar dashboard CRM' });
  }
});

const aiInsightsCache = new Map();

router.get('/ai/insights', async (req, res) => {
  const gestorDefaultTips = [
    'Configura mensajes de bienvenida en WhatsApp con saludo, lista de requisitos y tiempo estimado; el primer contacto marca la confianza del cliente.',
    'Define un protocolo de 3 seguimientos (día 1, 3 y 7) para prospectos en espera; en trámites vehiculares muchas ventas se cierran en el segundo mensaje.',
    'Usa una plantilla de precalificación en el primer chat (documentación, adeudos, plazo) para cotizar más rápido y dar una experiencia más profesional.',
  ];
  const concesionariaDefaultTips = [
    'Responde leads en menos de 2 horas con fotos del vehículo y opciones de financiamiento; la velocidad cierra ventas en concesionarias.',
    'Programa visitas al showroom con recordatorio automático; los clientes que visitan tienen mucha más probabilidad de comprar.',
    'Prepara una ficha comparativa (precio, kilometraje, garantía) antes de la negociación para generar confianza y acelerar el cierre.',
  ];

  const sendInsights = (uid, insights) => {
    const payload = insights.length > 0 ? insights : (req.user.role === 'concesionaria' ? concesionariaDefaultTips : gestorDefaultTips);
    aiInsightsCache.set(uid, { date: new Date().toDateString(), insights: payload });
    return res.json({ insights: payload });
  };

  try {
    const uid = req.orgId;
    const today = new Date().toDateString();
    const cached = aiInsightsCache.get(uid);
    if (cached?.date === today) {
      return res.json({ insights: cached.insights });
    }

    const role = req.user.role;
    const defaultTips = role === 'concesionaria' ? concesionariaDefaultTips : gestorDefaultTips;
    let user = await get('SELECT ai_provider, ai_api_key FROM users WHERE id = ?', [uid]);
    if (!user || !user.ai_provider || !user.ai_api_key) {
      user = await get("SELECT ai_provider, ai_api_key FROM users WHERE role = 'admin' LIMIT 1");
    }
    if (!user || !user.ai_provider || !user.ai_api_key) {
      return sendInsights(uid, defaultTips);
    }

    const dealType = dealTypeForRole(role);
    const wonStage = role === 'gestor' ? 'completado' : 'vendido';
    const lostStage = 'perdido';

    const access = dealAccessFilter(req.user);
    const dealParams = (extra = []) => [uid, dealType, ...extra, ...access.params];

    const [total, won, lost, avgResponse] = await Promise.all([
      get(`SELECT COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ?${access.sql}`, dealParams()),
      get(`SELECT COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ? AND stage = ?${access.sql}`, dealParams([wonStage])),
      get(`SELECT COUNT(*) as c FROM crm_deals WHERE user_id = ? AND deal_type = ? AND stage = ?${access.sql}`, dealParams([lostStage])),
      get(`SELECT AVG(TIMESTAMPDIFF(HOUR, created_at, first_response_at)) as h FROM crm_deals WHERE user_id = ? AND deal_type = ? AND first_response_at IS NOT NULL${access.sql}`, dealParams()),
    ]);

    const totalCount = total.c || 0;
    const conversionRate = totalCount > 0 ? Math.round(((won.c || 0) / totalCount) * 100) : 0;
    const avgH = avgResponse.h ? Math.round(Number(avgResponse.h)) : null;

    const activityLevel = totalCount === 0 ? 'inicio' : totalCount < 8 ? 'crecimiento' : 'activo';
    const conversionLevel = conversionRate < 15 ? 'oportunidad' : conversionRate < 35 ? 'estable' : 'solido';
    const responseLevel = avgH === null ? 'sin_datos' : avgH > 12 ? 'mejorable' : avgH > 2 ? 'aceptable' : 'rapido';

    if (totalCount === 0) {
      return sendInsights(uid, defaultTips);
    }

    let prompt = `Eres un coach de ventas motivador para gestorías vehiculares y concesionarias en México.

Perfil del usuario (contexto interno, NO lo cites ni uses cifras exactas):
- Tipo de negocio: ${role === 'gestor' ? 'gestoría vehicular' : 'concesionaria'}
- Etapa de actividad en CRM: ${activityLevel}
- Nivel de conversión: ${conversionLevel}
- Velocidad de primera respuesta: ${responseLevel}

REGLAS ESTRICTAS:
- NUNCA digas "tienes pocos clientes", "no tienes ventas", "solo tienes X", "tu tasa es muy baja", "estás muy atrasado" ni nada que desanime.
- NUNCA menciones números exactos, porcentajes ni estadísticas del usuario en tu respuesta.
- Tono positivo, profesional y constructivo: como un mentor que quiere que crezcan en la plataforma.
- Cada punto debe ser un TIP práctico aplicable hoy (WhatsApp, seguimiento, plantillas, precalificación, post-venta, fidelización).
- Enfócate en buenas prácticas del sector y próximos pasos recomendados, no en lo que "falta" o "está mal".

Devuelve EXACTAMENTE 3 tips accionables, numerados (1. 2. 3.), separados por salto de línea. Nada más.`;

    let aiConfigs = [];
    try {
      if (user.ai_api_key && user.ai_api_key.trim().startsWith('[')) {
        aiConfigs = JSON.parse(user.ai_api_key);
      } else {
        const keys = (user.ai_api_key || '').split(',').map(k => k.trim()).filter(Boolean);
        aiConfigs = keys.map(k => ({ provider: user.ai_provider, key: k }));
      }
    } catch (e) {
      aiConfigs = [{ provider: user.ai_provider, key: user.ai_api_key }];
    }

    const validConfigs = aiConfigs.filter(c => c.provider && c.key);
    if (!validConfigs.length) {
      throw new Error('Configuración de IA incompleta');
    }

    let generatedText = '';
    let lastGlobalError = null;

    keyLoop: for (const cfg of validConfigs) {
      const { provider, key } = cfg;

      if (provider === 'gemini') {
        const { GoogleGenerativeAI } = await import('@google/generative-ai');
        const modelsToTry = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-pro-latest'];
        const genAI = new GoogleGenerativeAI(key);
        
        for (const modelName of modelsToTry) {
          try {
            const model = genAI.getGenerativeModel({ model: modelName });
            const result = await model.generateContent(prompt);
            const response = await result.response;
            generatedText = response.text();
            break keyLoop;
          } catch (err) {
            lastGlobalError = err;
            if (err.message && err.message.includes('404')) continue;
            break; // Intentar la siguiente config
          }
        }
      } else if (provider === 'openai' || provider === 'deepseek') {
        const endpoint = provider === 'deepseek' ? 'https://api.deepseek.com/chat/completions' : 'https://api.openai.com/v1/chat/completions';
        const modelName = provider === 'deepseek' ? 'deepseek-chat' : 'gpt-3.5-turbo';

        try {
          const resp = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${key}`
            },
            body: JSON.stringify({
              model: modelName,
              messages: [{ role: 'user', content: prompt }],
              max_tokens: 300,
              temperature: 0.7
            })
          });
          if (!resp.ok) {
            const errText = await resp.text();
            lastGlobalError = new Error(errText);
            continue; // Intentar la siguiente config
          }
          const data = await resp.json();
          generatedText = data.choices[0].message.content;
          break keyLoop;
        } catch (err) {
          lastGlobalError = err;
          continue; // Intentar la siguiente config
        }
      }
    }
    
    if (!generatedText && lastGlobalError) throw lastGlobalError;
    if (!generatedText) throw new Error('No se pudo generar análisis con ningún proveedor.');

    const insights = generatedText.split('\n').map(l => l.trim()).filter(l => l.match(/^[1-3]\./)).map(l => l.replace(/^[1-3]\.\s*/, ''));
    const finalInsights = insights.length > 0 ? insights : generatedText.split('\n').filter(l => l.trim() !== '');
    return sendInsights(uid, finalInsights.length > 0 ? finalInsights : defaultTips);
  } catch (err) {
    console.error('Error AI Insights:', err.message);
    const fallback = req.user.role === 'concesionaria' ? concesionariaDefaultTips : gestorDefaultTips;
    return sendInsights(req.orgId, fallback);
  }
});

router.get('/deals', async (req, res) => {
  try {
    const uid = req.orgId;
    const dealType = dealTypeForRole(req.user.role);
    const { q, stage } = req.query;

    const { assignedTo } = req.query;
    const access = dealAccessFilter(req.user);
    let sql = `
      SELECT d.*,
             c.name as contact_name, c.email as contact_email, c.phone as contact_phone,
             c.whatsapp as contact_whatsapp,
             COALESCE(i.message, d.client_message) as client_message, i.reply as client_reply,
             a.make, a.model,
             asg.name as assigned_to_name, clb.name as closed_by_name,
             per.name as perito_name,
             ${DEAL_VEHICLE_SELECT},
             DATEDIFF(NOW(), d.stage_changed_at) as days_in_stage
      FROM crm_deals d
      JOIN contacts c ON c.id = d.contact_id
      LEFT JOIN auto_inquiries i ON d.ref_type = 'auto_inquiry' AND d.ref_id = i.id
      LEFT JOIN autos a ON d.auto_id = a.id
      LEFT JOIN users asg ON asg.id = d.assigned_to
      LEFT JOIN users clb ON clb.id = d.closed_by
      LEFT JOIN users per ON per.id = d.perito_id
      ${DEAL_VEHICLE_JOIN}
      WHERE d.user_id = ? AND d.deal_type = ?
    `;
    const params = [uid, dealType];

    sql += access.sql;
    params.push(...access.params);

    if (stage) {
      sql += ' AND d.stage = ?';
      params.push(stage);
    }
    if (assignedTo) {
      if (assignedTo === 'unassigned') {
        sql += ' AND d.assigned_to IS NULL';
      } else {
        sql += ' AND d.assigned_to = ?';
        params.push(assignedTo);
      }
    }
    if (q) {
      sql += ` AND (
        c.name LIKE ? OR c.email LIKE ? OR c.phone LIKE ? OR c.whatsapp LIKE ?
        OR d.title LIKE ? OR d.tracking_code LIKE ?
        OR cv.plate LIKE ? OR cv.make LIKE ? OR cv.model LIKE ?
      )`;
      const term = `%${q}%`;
      params.push(term, term, term, term, term, term, term, term, term);
    }
    sql += ' ORDER BY d.updated_at DESC';

    const rows = await query(sql, params);
    res.json(rows.map(dealRow));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar deals' });
  }
});

router.post('/deals', async (req, res) => {
  try {
    const role = req.user.role;
    if (!['concesionaria', 'gestor'].includes(role)) {
      return res.status(403).json({ error: 'No autorizado para crear trámites o leads manuales' });
    }

    const uid = req.orgId;
    const {
      clientName, clientEmail, clientPhone, title, autoId, serviceName, location,
      message, estimatedValue, stage, vehicleId, contactId,
    } = req.body;

    if (!clientName?.trim()) {
      return res.status(400).json({ error: 'El nombre del cliente es obligatorio' });
    }

    const userRow = await get('SELECT crm_stages FROM users WHERE id = ?', [uid]);
    const allowedStages = stagesForRole(role, userRow?.crm_stages);
    const dealStage = stage || initialStageForRole(role);
    const isCustom = dealStage.startsWith('etapa_');
    if (!allowedStages.includes(dealStage) && !isCustom) {
      return res.status(400).json({ error: 'Etapa inválida' });
    }

    let dealId;
    let clientAccess = null;
    if (role === 'concesionaria') {
      dealId = await createManualVentaDeal(uid, {
        clientName,
        clientEmail,
        clientPhone,
        title,
        autoId,
        message,
        estimatedValue,
        stage: dealStage,
      });
      if (isConcesionariaStaff(req.user)) {
        await run(
          'UPDATE crm_deals SET assigned_to = ?, assigned_at = NOW() WHERE id = ? AND user_id = ?',
          [req.user.id, dealId, uid],
        );
      }
    } else {
      const created = await createManualTramiteDeal(uid, {
        clientName,
        clientEmail,
        clientPhone,
        title,
        serviceName,
        location,
        message,
        estimatedValue,
        vehicleId: vehicleId || null,
        contactId: contactId || null,
        stage: dealStage,
      });
      dealId = created.dealId;
      clientAccess = created.clientAccess;
    }

    const row = await get(`
      SELECT d.*,
             c.name as contact_name, c.email as contact_email, c.phone as contact_phone,
             c.whatsapp as contact_whatsapp,
             COALESCE(i.message, d.client_message) as client_message, i.reply as client_reply,
             a.make, a.model,
             ${DEAL_VEHICLE_SELECT},
             DATEDIFF(NOW(), d.stage_changed_at) as days_in_stage
      FROM crm_deals d
      JOIN contacts c ON c.id = d.contact_id
      LEFT JOIN auto_inquiries i ON d.ref_type = 'auto_inquiry' AND d.ref_id = i.id
      LEFT JOIN autos a ON d.auto_id = a.id
      ${DEAL_VEHICLE_JOIN}
      WHERE d.id = ? AND d.user_id = ?
    `, [dealId, uid]);

    const payload = dealRow(row);
    if (clientAccess) payload.clientAccess = clientAccess;
    res.status(201).json(payload);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Error al crear lead' });
  }
});

router.get('/today', async (req, res) => {
  try {
    const uid = req.orgId;
    const role = req.user.role;
    const dealType = dealTypeForRole(role);
    const wonStage = role === 'gestor' ? 'completado' : 'vendido';
    const initial = initialStageForRole(role);
    const access = dealAccessFilter(req.user);

    const [overdueTasks, todayTasks, stalledDeals, uncontactedDeals] = await Promise.all([
      query(`
        SELECT t.*, d.title as deal_title, c.name as contact_name
        FROM crm_tasks t
        JOIN crm_deals d ON d.id = t.deal_id
        JOIN contacts c ON c.id = d.contact_id
        WHERE t.user_id = ? AND t.completed = 0 AND t.due_at < NOW()${access.sql}
        ORDER BY t.due_at ASC LIMIT 20
      `, [uid, ...access.params]),
      query(`
        SELECT t.*, d.title as deal_title, c.name as contact_name
        FROM crm_tasks t
        JOIN crm_deals d ON d.id = t.deal_id
        JOIN contacts c ON c.id = d.contact_id
        WHERE t.user_id = ? AND t.completed = 0 AND DATE(t.due_at) = CURDATE()${access.sql}
        ORDER BY t.due_at ASC LIMIT 20
      `, [uid, ...access.params]),
      query(`
        SELECT d.*, c.name as contact_name, c.email as contact_email, c.phone as contact_phone,
               c.whatsapp as contact_whatsapp,
               DATEDIFF(NOW(), d.stage_changed_at) as days_in_stage
        FROM crm_deals d
        JOIN contacts c ON c.id = d.contact_id
        WHERE d.user_id = ? AND d.deal_type = ? AND d.stage NOT IN (?, 'perdido')
          AND d.stage_changed_at < DATE_SUB(NOW(), INTERVAL 2 DAY)${access.sql}
        ORDER BY d.stage_changed_at ASC LIMIT 15
      `, [uid, dealType, wonStage, ...access.params]),
      query(`
        SELECT d.*, c.name as contact_name, c.email as contact_email, c.phone as contact_phone,
               c.whatsapp as contact_whatsapp,
               DATEDIFF(NOW(), d.stage_changed_at) as days_in_stage
        FROM crm_deals d
        JOIN contacts c ON c.id = d.contact_id
        WHERE d.user_id = ? AND d.deal_type = ? AND d.stage NOT IN (?, 'perdido')
          AND d.first_response_at IS NULL${access.sql}
        ORDER BY d.created_at ASC LIMIT 15
      `, [uid, dealType, wonStage, ...access.params]),
    ]);

    res.json({
      overdueTasks: overdueTasks.map(taskRow),
      todayTasks: todayTasks.map(taskRow),
      stalledDeals: stalledDeals.map(dealRow),
      uncontactedDeals: uncontactedDeals.map(dealRow),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar bandeja de hoy' });
  }
});

router.get('/deals/:id', async (req, res) => {
  try {
    const uid = req.orgId;
    const dealType = dealTypeForRole(req.user.role);
    const access = dealAccessFilter(req.user);
    const row = await get(`
      SELECT d.*,
             c.name as contact_name, c.email as contact_email, c.phone as contact_phone,
             c.whatsapp as contact_whatsapp, c.source as contact_source, c.notes as contact_notes,
             COALESCE(i.message, d.client_message) as client_message, i.reply as client_reply,
             a.make, a.model,
             asg.name as assigned_to_name, clb.name as closed_by_name,
             per.name as perito_name,
             ${DEAL_VEHICLE_SELECT},
             DATEDIFF(NOW(), d.stage_changed_at) as days_in_stage
      FROM crm_deals d
      JOIN contacts c ON c.id = d.contact_id
      LEFT JOIN auto_inquiries i ON d.ref_type = 'auto_inquiry' AND d.ref_id = i.id
      LEFT JOIN autos a ON d.auto_id = a.id
      LEFT JOIN users asg ON asg.id = d.assigned_to
      LEFT JOIN users clb ON clb.id = d.closed_by
      LEFT JOIN users per ON per.id = d.perito_id
      ${DEAL_VEHICLE_JOIN}
      WHERE d.id = ? AND d.user_id = ? AND d.deal_type = ?${access.sql}
    `, [req.params.id, uid, dealType, ...access.params]);

    if (!row) return res.status(404).json({ error: 'Deal no encontrado' });

    const activities = await query(`
      SELECT id, activity_type as activityType, content, created_at as createdAt
      FROM crm_activities WHERE deal_id = ? ORDER BY created_at DESC
    `, [req.params.id]);

    const tasks = await query(`
      SELECT id, deal_id, title, due_at, completed, created_at
      FROM crm_tasks WHERE deal_id = ? ORDER BY due_at ASC
    `, [req.params.id]);

    const contact = await get('SELECT * FROM contacts WHERE id = ?', [row.contact_id]);
    const contactVehiclesRaw = await query(
      `SELECT * FROM contact_vehicles WHERE contact_id = ? AND user_id = ? ORDER BY plate ASC`,
      [row.contact_id, uid],
    );
    await syncVehicleDocumentsFromClientSiblings(uid, contactVehiclesRaw);
    const vehicleIds = contactVehiclesRaw.map((v) => v.id);
    const docsByVehicle = {};
    if (vehicleIds.length) {
      const placeholders = vehicleIds.map(() => '?').join(',');
      const vDocs = await query(
        `SELECT * FROM contact_vehicle_documents
         WHERE vehicle_id IN (${placeholders}) AND user_id = ?
         ORDER BY created_at DESC`,
        [...vehicleIds, uid],
      );
      for (const doc of vDocs) {
        if (!docsByVehicle[doc.vehicle_id]) docsByVehicle[doc.vehicle_id] = [];
        docsByVehicle[doc.vehicle_id].push(vehicleDocumentRow(doc));
      }
    }
    const contactVehicles = contactVehiclesRaw.map((v) => ({
      ...vehicleRowWithVerification(v),
      documents: docsByVehicle[v.id] || [],
    }));

    const peritoUploads = await query(
      `SELECT id, doc_type AS docType, file_url AS fileUrl, file_name AS fileName, created_at AS createdAt
       FROM perito_deal_uploads WHERE deal_id = ? ORDER BY created_at DESC`,
      [req.params.id],
    ).catch(() => []);

    res.json({
      ...dealRow(row),
      contact: contactRow(contact),
      contactVehicles,
      peritoUploads,
      activities,
      tasks: tasks.map(t => ({
        id: t.id,
        dealId: t.deal_id,
        title: t.title,
        dueAt: t.due_at,
        completed: !!t.completed,
        createdAt: t.created_at,
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar deal' });
  }
});

router.post('/deals/:id/ai-reply', async (req, res) => {
  try {
    const uid = req.orgId;
    let user = await get('SELECT ai_provider, ai_api_key FROM users WHERE id = ?', [uid]);
    if (!user || !user.ai_provider || !user.ai_api_key) {
      user = await get("SELECT ai_provider, ai_api_key FROM users WHERE role = 'admin' LIMIT 1");
    }
    if (!user || !user.ai_provider || !user.ai_api_key) {
      return res.status(400).json({ error: 'El administrador debe configurar el proveedor de IA y API Key globalmente.' });
    }

    const access = dealAccessFilter(req.user);
    const row = await get(`
      SELECT d.title, i.message as client_message
      FROM crm_deals d
      LEFT JOIN auto_inquiries i ON d.ref_type = 'auto_inquiry' AND d.ref_id = i.id
      WHERE d.id = ? AND d.user_id = ?${access.sql}
    `, [req.params.id, uid, ...access.params]);

    if (!row) return res.status(404).json({ error: 'Deal no encontrado' });

    // Try to get chat history context
    const messages = await query(`
      SELECT message, sender_id FROM chat_messages
      WHERE deal_id = ? AND COALESCE(channel, 'client') = 'client'
      ORDER BY created_at ASC LIMIT 10
    `, [req.params.id]);

    let prompt = `Eres un asistente virtual para una empresa automotriz o de trámites vehiculares.
Actúas en nombre del gestor/concesionario para responder al cliente.
Trámite: ${row.title}
Mensaje inicial del cliente: "${row.client_message || 'El cliente ha solicitado información.'}"
`;
    if (messages.length > 0) {
      prompt += "\nHistorial reciente del chat:\n";
      for (const msg of messages) {
        const isMe = msg.sender_id === uid;
        prompt += `${isMe ? 'Gestor' : 'Cliente'}: ${msg.message}\n`;
      }
    }
    prompt += `\nInstrucción: Redacta una respuesta amable, profesional y concisa (máximo 3 párrafos cortos) al cliente. Solo devuelve la respuesta.`;

    let generatedText = '';
    try {
      generatedText = await callAIProvider(user, 'Eres un asistente útil que responde a clientes.', [], prompt);
    } catch (e) {
      throw e;
    }

    res.json({ reply: generatedText });
  } catch (err) {
    console.error('Error IA:', err.message);
    res.status(500).json({ error: 'Error al generar la respuesta con IA: ' + err.message });
  }
});

router.patch('/deals/:id', async (req, res) => {
  try {
    const uid = req.orgId;
    const role = req.user.role;
    const {
      stage, internalNotes, estimatedValue, lostReason, assignedTo, peritoId, vehicleId,
      peritoServiceCost, peritoServicePaid, procedureState, procedureHolderName,
    } = req.body;

    const deal = await loadDealForRequest(req, req.params.id);
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    const expectedDealType = dealTypeForRole(role);
    if (deal.deal_type !== expectedDealType) {
      return res.status(404).json({ error: 'Deal no encontrado' });
    }

    const assigneeProvided = assignedTo !== undefined;
    if (assigneeProvided && isConcesionariaStaff(req.user)) {
      return res.status(403).json({ error: 'Solo el administrador puede asignar leads' });
    }
    let assigneeId = null;
    if (assigneeProvided && assignedTo) {
      const validAssignee = await get(
        'SELECT id FROM users WHERE id = ? AND (id = ? OR parent_id = ?)',
        [assignedTo, uid, uid],
      );
      if (!validAssignee) return res.status(400).json({ error: 'Vendedor no válido' });
      assigneeId = assignedTo;
    }

    const userRow = await get('SELECT crm_stages FROM users WHERE id = ?', [uid]);
    const allowedStages = stagesForRole(role, userRow?.crm_stages);
    const isCustom = stage && stage.startsWith('etapa_');
    if (stage && !allowedStages.includes(stage) && !isCustom && !['completado', 'perdido'].includes(stage)) {
      return res.status(400).json({ error: 'Etapa inválida' });
    }
    // Solo exigir motivo si la etapa es pérdida real (en TVM el id `perdido` es "PAGO DE LINEA")
    if (stage && isLostStageId(stage, role, userRow?.crm_stages) && !lostReason && !deal.lost_reason) {
      return res.status(400).json({ error: 'Indica el motivo de pérdida' });
    }

    if (stage !== undefined && stage !== deal.stage && isDealPaymentLocked(deal, userRow?.crm_stages)) {
      return res.status(400).json({
        error: 'Este trámite está en etapa de Pago. Registra el pago antes de moverlo a otra columna.',
      });
    }

    if (stage !== undefined && stage !== deal.stage && isPaidDealBackwardMoveBlocked(deal, role, userRow?.crm_stages, stage)) {
      return res.status(400).json({
        error: 'Los trámites ya pagados solo pueden avanzar a etapas posteriores, no retroceder.',
      });
    }

    const oldStage = deal.stage;
    const sets = ['updated_at = NOW()'];
    const params = [];

    if (stage !== undefined) {
      sets.push('stage = ?');
      params.push(stage);
      if (stage !== oldStage) {
        sets.push('stage_changed_at = NOW()');
      }
    }
    if (internalNotes !== undefined) {
      sets.push('internal_notes = ?');
      params.push(internalNotes);
    }
    if (estimatedValue !== undefined) {
      sets.push('estimated_value = ?');
      params.push(estimatedValue);
    }
    if (lostReason !== undefined) {
      sets.push('lost_reason = ?');
      params.push(lostReason);
    }
    if (assigneeProvided) {
      sets.push('assigned_to = ?');
      params.push(assigneeId);
      sets.push(assigneeId ? 'assigned_at = NOW()' : 'assigned_at = NULL');
    }

    if (peritoId !== undefined && role === 'gestor') {
      if (peritoId) {
        const perito = await get(
          "SELECT id FROM users WHERE id = ? AND role = 'perito' AND parent_id = ?",
          [peritoId, uid],
        );
        if (!perito) return res.status(400).json({ error: 'Perito no válido' });
        sets.push('perito_id = ?', 'perito_assigned_at = NOW()', 'perito_stage = ?', 'perito_poliza_status = ?');
        params.push(peritoId, 'tramite', 'pendiente');
      } else {
        sets.push('perito_id = NULL', 'perito_assigned_at = NULL', 'perito_stage = NULL',
          'perito_poliza_status = ?', 'perito_completed_at = NULL');
        params.push('pendiente');
      }
    }

    if (peritoServiceCost !== undefined && role === 'gestor') {
      const cost = peritoServiceCost === null || peritoServiceCost === ''
        ? null
        : Number(peritoServiceCost);
      if (cost != null && (!Number.isFinite(cost) || cost < 0)) {
        return res.status(400).json({ error: 'Costo de servicio inválido' });
      }
      sets.push('perito_service_cost = ?');
      params.push(cost);
    }

    if (peritoServicePaid !== undefined && role === 'gestor') {
      if (!['pendiente', 'pagado'].includes(peritoServicePaid)) {
        return res.status(400).json({ error: 'Estatus de pago inválido' });
      }
      sets.push('perito_service_paid = ?');
      params.push(peritoServicePaid);
      // Fecha de pago: se fija al pasar a pagado y se limpia al volver a pendiente
      const wasPaid = deal.perito_service_paid === 'pagado';
      if (peritoServicePaid === 'pagado' && !wasPaid) {
        sets.push('perito_service_paid_at = NOW()');
      } else if (peritoServicePaid === 'pendiente' && wasPaid) {
        sets.push('perito_service_paid_at = NULL');
      }
    }

    if (vehicleId !== undefined && role === 'gestor') {
      if (vehicleId) {
        const vehicle = await get(
          'SELECT id FROM contact_vehicles WHERE id = ? AND contact_id = ? AND user_id = ?',
          [vehicleId, deal.contact_id, uid],
        );
        if (!vehicle) return res.status(400).json({ error: 'Vehículo no válido para este cliente' });
        sets.push('vehicle_id = ?');
        params.push(vehicle.id);
      } else {
        sets.push('vehicle_id = NULL');
      }
    }

    if (procedureState !== undefined && role === 'gestor') {
      const cleaned = sanitizeMexicoState(procedureState);
      if (cleaned === undefined) {
        return res.status(400).json({ error: 'Estado mexicano inválido' });
      }
      sets.push('procedure_state = ?');
      params.push(cleaned);
    }

    if (procedureHolderName !== undefined && role === 'gestor') {
      const holder = procedureHolderName == null
        ? null
        : String(procedureHolderName).trim().slice(0, 180) || null;
      sets.push('procedure_holder_name = ?');
      params.push(holder);
    }

    // Registrar qué vendedor cerró el trámite (queda como histórico de desempeño)
    const wonStage = role === 'gestor' ? 'completado' : 'vendido';
    if (stage !== undefined && stage !== oldStage) {
      if (stage === wonStage) {
        const creditId = (assigneeProvided ? assigneeId : deal.assigned_to) || req.user.id;
        sets.push('closed_by = ?');
        params.push(creditId);
      } else if (oldStage === wonStage) {
        sets.push('closed_by = NULL');
      }
    }

    params.push(req.params.id, uid);
    await run(`UPDATE crm_deals SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, params);

    // Pago a perito → gasto automático en Finanzas (y se revierte si vuelve a pendiente).
    if (
      peritoServicePaid !== undefined
      && role === 'gestor'
      && peritoServicePaid !== (deal.perito_service_paid === 'pagado' ? 'pagado' : 'pendiente')
    ) {
      if (peritoServicePaid === 'pagado') {
        const costRaw = peritoServiceCost !== undefined
          ? peritoServiceCost
          : deal.perito_service_cost;
        const cost = costRaw === null || costRaw === '' || costRaw === undefined
          ? null
          : Number(costRaw);
        await ensurePeritoServiceExpense({
          ...deal,
          id: req.params.id,
          perito_service_cost: cost,
          perito_id: peritoId !== undefined ? peritoId : deal.perito_id,
        }, uid);
      } else {
        await clearPeritoServiceExpense(req.params.id, uid);
        await run(
          `UPDATE crm_deals
           SET perito_service_receipt_url = NULL, perito_service_receipt_name = NULL, updated_at = NOW()
           WHERE id = ? AND user_id = ?`,
          [req.params.id, uid],
        );
      }
    }

    // FASE 3.2: Review Email Simulation
    if (stage === 'completado' && oldStage !== 'completado') {
      const contact = await get('SELECT email FROM contacts WHERE id = ?', [deal.contact_id]);
      if (contact && contact.email) {
        console.log(`\n[SIMULACIÓN CORREO] Enviando email a ${contact.email} para calificar la gestoría.`);
        console.log(`[SIMULACIÓN CORREO] Link: http://localhost:4200/review/${req.params.id}\n`);
      }
    }

    const initial = initialStageForRole(role);
    if (stage && stage !== initial && oldStage === initial) {
      await markFirstResponse(req.params.id);
    }
    if (stage && stage !== oldStage && stage !== initial) {
      await markFirstResponse(req.params.id);
    }

    if (stage && stage !== oldStage) {
      await run(
        `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content) VALUES (?, ?, ?, 'stage_change', ?)`,
        [uuid(), req.params.id, uid, `Etapa: ${oldStage} → ${stage}`]
      );
      processStageChangeAutomations(req.params.id, stage);

      if (deal.ref_type === 'solicitud' && deal.ref_id) {
        const solStatus = mapDealStageToSolicitudStatus(stage, role, userRow?.crm_stages);
        await run('UPDATE solicitudes SET status = ? WHERE id = ?', [solStatus, deal.ref_id]);
      }
      if (deal.ref_type === 'auto_inquiry' && deal.ref_id && ['contactado', 'interesado', 'visita', 'negociacion', 'vendido'].includes(stage)) {
        await run("UPDATE auto_inquiries SET status = 'respondido' WHERE id = ?", [deal.ref_id]);
      }
    }

    const updated = await get(`
      SELECT d.*, asg.name as assigned_to_name, clb.name as closed_by_name, per.name as perito_name,
             ${DEAL_VEHICLE_SELECT}
      FROM crm_deals d
      LEFT JOIN users asg ON asg.id = d.assigned_to
      LEFT JOIN users clb ON clb.id = d.closed_by
      LEFT JOIN users per ON per.id = d.perito_id
      ${DEAL_VEHICLE_JOIN}
      WHERE d.id = ?
    `, [req.params.id]);
    res.json(dealRow(updated));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar deal' });
  }
});

router.delete('/deals/:id', async (req, res) => {
  try {
    const deal = await loadDealForRequest(req, req.params.id);
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    const expectedDealType = dealTypeForRole(req.user.role);
    if (deal.deal_type !== expectedDealType) {
      return res.status(404).json({ error: 'Deal no encontrado' });
    }

    await deleteDealCascade(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al eliminar deal' });
  }
});

router.post('/deals/:id/activities', async (req, res) => {
  try {
    const uid = req.orgId;
    const { content, activityType = 'note' } = req.body;
    if (!content?.trim()) return res.status(400).json({ error: 'Contenido requerido' });

    const deal = await loadDealForRequest(req, req.params.id);
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    const id = uuid();
    await run(
      `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content) VALUES (?, ?, ?, ?, ?)`,
      [id, req.params.id, uid, activityType, content.trim()],
    );

    await run('UPDATE crm_deals SET updated_at = NOW() WHERE id = ?', [req.params.id]);
    await markFirstResponse(req.params.id);

    res.status(201).json({ id, activityType, content: content.trim() });
  } catch (err) {
    res.status(500).json({ error: 'Error al guardar actividad' });
  }
});

router.post('/deals/:id/reply', async (req, res) => {
  try {
    const uid = req.orgId;
    const { reply } = req.body;
    if (!reply?.trim()) return res.status(400).json({ error: 'Respuesta requerida' });

    const deal = await loadDealForRequest(req, req.params.id);
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });
    if (deal.ref_type !== 'auto_inquiry' || !deal.ref_id) {
      return res.status(400).json({ error: 'Este deal no tiene mensaje asociado' });
    }

    await run(
      "UPDATE auto_inquiries SET reply = ?, status = 'respondido' WHERE id = ? AND user_id = ?",
      [reply.trim(), deal.ref_id, uid],
    );

    const newStage = deal.stage === 'lead_nuevo' ? 'contactado' : deal.stage;
    await run(
      `UPDATE crm_deals SET stage = ?, stage_changed_at = IF(stage = ?, stage_changed_at, NOW()), updated_at = NOW() WHERE id = ?`,
      [newStage, newStage, req.params.id],
    );

    await run(
      `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content) VALUES (?, ?, ?, 'message', ?)`,
      [uuid(), req.params.id, uid, reply.trim()],
    );
    await markFirstResponse(req.params.id);

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al responder' });
  }
});

router.get('/contacts/:id', async (req, res) => {
  try {
    const uid = req.orgId;
    const pipeline = pipelineForRole(req.user.role);
    const dealType = dealTypeForRole(req.user.role);
    const contact = await get(
      `SELECT c.*, per.name AS perito_name
       FROM contacts c
       LEFT JOIN users per ON per.id = c.perito_id
       WHERE c.id = ? AND c.user_id = ? AND c.pipeline = ?`,
      [req.params.id, uid, pipeline],
    );
    if (!contact) return res.status(404).json({ error: 'Contacto no encontrado' });

    const linkedClient = await get(
      `SELECT registration_source AS client_registration_source, created_at AS client_user_created_at
       FROM users
       WHERE role = 'cliente' AND (
         (? IS NOT NULL AND ? != '' AND LOWER(email) = LOWER(?))
         OR (? IS NOT NULL AND ? != '' AND phone = ?)
       )
       ORDER BY CASE WHEN registration_source = 'self' THEN 0 ELSE 1 END, created_at DESC
       LIMIT 1`,
      [
        contact.email, contact.email, contact.email,
        contact.phone, contact.phone, contact.phone,
      ],
    );
    if (linkedClient) {
      contact.client_registration_source = linkedClient.client_registration_source;
      contact.client_user_created_at = linkedClient.client_user_created_at;
    }

    const access = dealAccessFilter(req.user);
    const deals = await query(`
      SELECT d.*, ${DEAL_VEHICLE_SELECT}, DATEDIFF(NOW(), d.stage_changed_at) as days_in_stage
      FROM crm_deals d
      ${DEAL_VEHICLE_JOIN}
      WHERE d.contact_id = ? AND d.user_id = ? AND d.deal_type = ?${access.sql}
      ORDER BY d.updated_at DESC
    `, [req.params.id, uid, dealType, ...access.params]);

    if (isConcesionariaStaff(req.user) && deals.length === 0) {
      return res.status(404).json({ error: 'Contacto no encontrado' });
    }

    const activities = await query(`
      SELECT a.id, a.activity_type as activityType, a.content, a.created_at as createdAt,
             d.title as dealTitle, d.id as dealId
      FROM crm_activities a
      JOIN crm_deals d ON d.id = a.deal_id
      WHERE d.contact_id = ? AND d.user_id = ? AND d.deal_type = ?${access.sql}
      ORDER BY a.created_at DESC LIMIT 50
    `, [req.params.id, uid, dealType, ...access.params]);

    const tasks = await query(`
      SELECT t.*, d.title as deal_title
      FROM crm_tasks t
      JOIN crm_deals d ON d.id = t.deal_id
      WHERE d.contact_id = ? AND d.user_id = ? AND d.deal_type = ?${access.sql}
      ORDER BY t.completed ASC, t.due_at ASC
    `, [req.params.id, uid, dealType, ...access.params]);

    const vehicles = await query(
      'SELECT * FROM contact_vehicles WHERE contact_id = ? AND user_id = ? ORDER BY created_at ASC',
      [req.params.id, uid],
    );
    await syncVehicleDocumentsFromClientSiblings(uid, vehicles);

    const vehicleIds = vehicles.map((v) => v.id);
    const docsByVehicle = {};
    if (vehicleIds.length) {
      const placeholders = vehicleIds.map(() => '?').join(',');
      const docs = await query(
        `SELECT * FROM contact_vehicle_documents
         WHERE vehicle_id IN (${placeholders}) AND user_id = ?
         ORDER BY created_at DESC`,
        [...vehicleIds, uid],
      );
      for (const doc of docs) {
        if (!docsByVehicle[doc.vehicle_id]) docsByVehicle[doc.vehicle_id] = [];
        docsByVehicle[doc.vehicle_id].push(vehicleDocumentRow(doc));
      }
    }

    res.json({
      contact: contactRow(contact),
      deals: deals.map(dealRow),
      activities,
      tasks: tasks.map(taskRow),
      vehicles: vehicles.map((v) => ({
        ...vehicleRowWithVerification(v),
        documents: docsByVehicle[v.id] || [],
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar contacto' });
  }
});

router.get('/contacts', async (req, res) => {
  try {
    const uid = req.orgId;
    const pipeline = pipelineForRole(req.user.role);
    const dealType = dealTypeForRole(req.user.role);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;
    const q = String(req.query.q || '').trim();
    const tramite = String(req.query.tramite || '').trim();
    const engomado = String(req.query.engomado || '').trim();
    const estado = String(req.query.estado || '').trim();
    const poliza = String(req.query.poliza || '').trim().toLowerCase();

    const where = ['c.user_id = ?', 'c.pipeline = ?'];
    const params = [uid, pipeline];

    const contactAccess = contactAccessFilter(req.user, uid, dealType);
    if (contactAccess.sql) {
      where.push(contactAccess.sql);
      params.push(...contactAccess.params);
    }

    const dealJoinAccess = dealAccessFilter(req.user, 'd');

    if (q) {
      where.push(`(
        c.name LIKE ? OR c.email LIKE ? OR c.phone LIKE ? OR c.whatsapp LIKE ?
        OR c.residence_state LIKE ?
        OR EXISTS (
          SELECT 1 FROM contact_vehicles cvq
          WHERE cvq.contact_id = c.id AND cvq.plate LIKE ?
        )
      )`);
      const like = `%${q}%`;
      params.push(like, like, like, like, like, like);
    }

    if (estado) {
      where.push(`EXISTS (
        SELECT 1 FROM contact_vehicles cvs
        WHERE cvs.contact_id = c.id AND cvs.state = ?
      )`);
      params.push(estado);
    }

    if (engomado) {
      where.push(`EXISTS (
        SELECT 1 FROM contact_vehicles cve
        WHERE cve.contact_id = c.id AND cve.engomado_color = ?
      )`);
      params.push(engomado);
    }

    if (tramite) {
      where.push(`EXISTS (
        SELECT 1 FROM crm_deals dt
        WHERE dt.contact_id = c.id AND dt.user_id = ? AND dt.deal_type = ? AND dt.title = ?
      )`);
      params.push(uid, dealType, tramite);
    }

    if (poliza === 'vencida') {
      where.push(`EXISTS (
        SELECT 1 FROM contact_vehicles cvp
        WHERE cvp.contact_id = c.id
          AND cvp.insurance_expiry IS NOT NULL
          AND cvp.insurance_expiry < CURDATE()
      )`);
    }

    const whereSql = where.join(' AND ');

    const countRow = await get(`
      SELECT COUNT(DISTINCT c.id) as total
      FROM contacts c
      WHERE ${whereSql}
    `, params);

    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safeLimit = Number(limit);
    const safeOffset = Number(offset);

    const rows = await query(`
      SELECT c.*,
        COUNT(DISTINCT d.id) as dealCount,
        COUNT(DISTINCT cv.id) as vehicleCount,
        GROUP_CONCAT(DISTINCT cv.plate ORDER BY cv.plate SEPARATOR ', ') as plates,
        GROUP_CONCAT(DISTINCT cv.engomado_color ORDER BY cv.engomado_color SEPARATOR ',') as engomados,
        GROUP_CONCAT(DISTINCT CONCAT(
          cv.plate, '|',
          COALESCE(cv.engomado_color, ''), '|',
          COALESCE(cv.state, ''), '|',
          COALESCE(DATE_FORMAT(cv.insurance_expiry, '%Y-%m-%d'), '')
        ) ORDER BY cv.plate SEPARATOR ';;') as vehicleSummary,
        GROUP_CONCAT(DISTINCT d.title ORDER BY d.title SEPARATOR ', ') as tramites,
        (
          SELECT u.registration_source FROM users u
          WHERE u.role = 'cliente' AND (
            (c.email IS NOT NULL AND c.email != '' AND LOWER(u.email) = LOWER(c.email))
            OR (c.phone IS NOT NULL AND c.phone != '' AND u.phone = c.phone)
          )
          ORDER BY CASE WHEN u.registration_source = 'self' THEN 0 ELSE 1 END, u.created_at DESC
          LIMIT 1
        ) AS client_registration_source,
        (
          SELECT u.created_at FROM users u
          WHERE u.role = 'cliente' AND (
            (c.email IS NOT NULL AND c.email != '' AND LOWER(u.email) = LOWER(c.email))
            OR (c.phone IS NOT NULL AND c.phone != '' AND u.phone = c.phone)
          )
          ORDER BY CASE WHEN u.registration_source = 'self' THEN 0 ELSE 1 END, u.created_at DESC
          LIMIT 1
        ) AS client_user_created_at
      FROM contacts c
      LEFT JOIN crm_deals d ON d.contact_id = c.id AND d.user_id = ? AND d.deal_type = ?${dealJoinAccess.sql}
      LEFT JOIN contact_vehicles cv ON cv.contact_id = c.id
      WHERE ${whereSql}
      GROUP BY c.id
      ORDER BY c.updated_at DESC
      LIMIT ${safeLimit} OFFSET ${safeOffset}
    `, [uid, dealType, ...dealJoinAccess.params, ...params]);

    const tramiteOptions = await query(`
      SELECT DISTINCT title
      FROM crm_deals
      WHERE user_id = ? AND deal_type = ? AND title IS NOT NULL AND TRIM(title) != ''
      ORDER BY title ASC
    `, [uid, dealType]);

    res.json({
      contacts: rows.map((r) => ({
        ...contactRow(r),
        dealCount: Number(r.dealCount || 0),
        engomados: r.engomados ? r.engomados.split(',').filter(Boolean) : [],
        vehicles: r.vehicleSummary
          ? r.vehicleSummary.split(';;').filter(Boolean).map((v) => {
            const [plate, engomado, state, insuranceExpiry] = v.split('|');
            const expiry = insuranceExpiry || null;
            const today = new Date();
            const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
            return {
              plate,
              engomado: engomado || null,
              state: state || null,
              insuranceExpiry: expiry,
              insuranceExpired: !!(expiry && expiry < ymd),
            };
          })
          : [],
        tramites: r.tramites || undefined,
      })),
      total,
      page,
      pageSize: limit,
      totalPages,
      tramiteOptions: tramiteOptions.map((t) => t.title),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar contactos' });
  }
});

router.post('/contacts', async (req, res) => {
  try {
    const uid = req.orgId;
    const pipeline = pipelineForRole(req.user.role);
    const personType = String(req.body.personType || req.body.person_type || 'fisica').toLowerCase() === 'moral'
      ? 'moral'
      : 'fisica';

    if (personType === 'moral') {
      const gestor = await get('SELECT slug, name FROM gestores WHERE user_id = ?', [uid]);
      if (!isTvmGestorSlug(gestor?.slug)) {
        return res.status(403).json({ error: 'Solo Trámites Vehiculares de México puede crear personas morales' });
      }

      const {
        razonSocial, rfc, phone, email, accountHolder, jobTitle, notes,
        fiscalStreet, fiscalExtNumber, fiscalIntNumber, fiscalColony,
        fiscalZip, fiscalCity, fiscalCountry,
      } = req.body;

      if (!String(razonSocial || '').trim()) {
        return res.status(400).json({ error: 'La razón social es obligatoria' });
      }
      if (!String(rfc || '').trim()) {
        return res.status(400).json({ error: 'El RFC es obligatorio' });
      }
      if (!String(accountHolder || '').trim()) {
        return res.status(400).json({ error: 'El titular de la cuenta es obligatorio' });
      }
      const cleanPhone = phone?.trim()
        ? (normalizeMxPhone(phone) || phone.replace(/\D/g, '') || phone.trim())
        : null;
      const cleanEmail = email?.trim()?.toLowerCase() || null;
      if (!cleanPhone && !cleanEmail) {
        return res.status(400).json({ error: 'Indica teléfono o correo de la empresa' });
      }

      const displayName = String(razonSocial).trim();
      const contact = await findOrCreateContact(uid, {
        name: displayName,
        email: cleanEmail,
        phone: cleanPhone,
        whatsapp: cleanPhone,
        source: 'manual_moral',
        pipeline,
      });

      const access = await ensureClientUser({
        clientName: String(accountHolder).trim() || displayName,
        clientEmail: cleanEmail,
        clientPhone: cleanPhone,
        gestorUserId: uid,
        gestorName: gestor?.name,
        serviceName: 'Cuenta empresa',
        resetPassword: true,
        profileType: 'moral',
      });

      await run(`
        UPDATE contacts SET
          name = ?, person_type = 'moral', rfc = ?, razon_social = ?,
          fiscal_street = ?, fiscal_ext_number = ?, fiscal_int_number = ?,
          fiscal_colony = ?, fiscal_zip = ?, fiscal_city = ?, fiscal_country = ?,
          account_holder = ?, job_title = ?,
          email = COALESCE(?, email), phone = COALESCE(?, phone), whatsapp = COALESCE(?, whatsapp),
          notes = COALESCE(?, notes),
          empresa_user_id = ?,
          updated_at = NOW()
        WHERE id = ? AND user_id = ?
      `, [
        displayName,
        String(rfc).trim().toUpperCase(),
        displayName,
        fiscalStreet?.trim() || null,
        fiscalExtNumber?.trim() || null,
        fiscalIntNumber?.trim() || null,
        fiscalColony?.trim() || null,
        fiscalZip?.trim() || null,
        fiscalCity?.trim() || null,
        fiscalCountry?.trim() || 'México',
        String(accountHolder).trim(),
        jobTitle?.trim() || null,
        cleanEmail,
        cleanPhone,
        cleanPhone,
        notes?.trim() || null,
        access?.userId || null,
        contact.id,
        uid,
      ]);

      const row = await get('SELECT * FROM contacts WHERE id = ?', [contact.id]);
      return res.status(201).json({
        ...contactRow(row),
        clientAccess: access || null,
      });
    }

    const { name, email, phone, whatsapp, notes, residenceState } = req.body;

    if (!name?.trim()) {
      return res.status(400).json({ error: 'El nombre es obligatorio' });
    }

    const cleanPhone = phone?.trim()
      ? (normalizeMxPhone(phone) || phone.replace(/\D/g, '') || phone.trim())
      : null;
    const cleanWhatsapp = whatsapp?.trim()
      ? (normalizeMxPhone(whatsapp) || whatsapp.replace(/\D/g, '') || whatsapp.trim())
      : cleanPhone;

    const contact = await findOrCreateContact(uid, {
      name: name.trim(),
      email: email?.trim() || null,
      phone: cleanPhone,
      whatsapp: cleanWhatsapp,
      source: 'manual',
      pipeline,
    });

    await run(`
      UPDATE contacts SET
        name = ?,
        person_type = 'fisica',
        email = COALESCE(?, email),
        phone = COALESCE(?, phone),
        whatsapp = COALESCE(?, whatsapp),
        notes = COALESCE(?, notes),
        residence_state = COALESCE(?, residence_state),
        updated_at = NOW()
      WHERE id = ? AND user_id = ?
    `, [
      name.trim(),
      email?.trim()?.toLowerCase() || null,
      cleanPhone,
      cleanWhatsapp,
      notes?.trim() || null,
      residenceState?.trim() || null,
      contact.id,
      uid,
    ]);

    const row = await get('SELECT * FROM contacts WHERE id = ?', [contact.id]);
    res.status(201).json(contactRow(row));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Error al crear contacto' });
  }
});

router.get('/verification-alerts', async (req, res) => {
  try {
    const uid = req.orgId;
    const rows = await query(`
      SELECT cv.*, c.name as contact_name, c.phone as contact_phone, c.email as contact_email
      FROM contact_vehicles cv
      JOIN contacts c ON c.id = cv.contact_id
      WHERE cv.user_id = ?
      ORDER BY cv.plate ASC
    `, [uid]);

    const alerts = rows
      .map(row => {
        const vehicle = vehicleRowWithVerification(row);
        return {
          ...vehicle,
          contactName: row.contact_name,
          contactPhone: row.contact_phone,
          contactEmail: row.contact_email,
        };
      })
      .filter(v => ['due', 'soon', 'overdue'].includes(v.verificationStatus));

    res.json(alerts);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar alertas de verificación' });
  }
});

router.get('/insurance-alerts', async (req, res) => {
  try {
    const uid = req.orgId;
    const rows = await query(`
      SELECT cv.*, c.name as contact_name, c.phone as contact_phone, c.email as contact_email
      FROM contact_vehicles cv
      JOIN contacts c ON c.id = cv.contact_id
      WHERE cv.user_id = ?
        AND cv.insurance_expiry IS NOT NULL
        AND cv.insurance_expiry < CURDATE()
      ORDER BY cv.insurance_expiry ASC, cv.plate ASC
    `, [uid]);

    res.json(rows.map((row) => {
      const vehicle = vehicleRowWithVerification(row);
      return {
        ...vehicle,
        contactName: row.contact_name,
        contactPhone: row.contact_phone,
        contactEmail: row.contact_email,
        verificationLabel: vehicle.insuranceExpiry
          ? `Póliza vencida el ${String(vehicle.insuranceExpiry).slice(0, 10).split('-').reverse().join('/')}`
          : 'Póliza vencida',
      };
    }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar pólizas vencidas' });
  }
});

/** Actividad de clientes con acceso al panel (online / last seen). */
router.get('/client-activity', async (req, res) => {
  try {
    if (!['gestor', 'concesionaria'].includes(req.user.role) && req.user.role !== 'admin') {
      // staff de gestoría también
    }
    const uid = req.orgId;
    const pipeline = pipelineForRole(req.user.role === 'concesionaria' ? 'concesionaria' : 'gestor');
    const contacts = await query(
      `SELECT id, name, email, phone, whatsapp
       FROM contacts
       WHERE user_id = ? AND pipeline = ?
       ORDER BY updated_at DESC
       LIMIT 500`,
      [uid, pipeline],
    );

    const byUser = new Map();
    for (const c of contacts) {
      const email = String(c.email || '').trim().toLowerCase();
      const phone = normalizeMxPhone(c.phone || c.whatsapp || '');
      let user = null;
      if (email) {
        user = await get("SELECT id, name, email, phone, last_seen_at, terms_accepted_at, created_at FROM users WHERE role = 'cliente' AND email = ?", [email]);
      }
      if (!user && phone) {
        user = await get("SELECT id, name, email, phone, last_seen_at, terms_accepted_at, created_at FROM users WHERE role = 'cliente' AND phone = ?", [phone]);
      }
      if (!user) continue;
      if (byUser.has(user.id)) {
        const prev = byUser.get(user.id);
        if (!prev.contactIds.includes(c.id)) prev.contactIds.push(c.id);
        continue;
      }
      byUser.set(user.id, {
        userId: user.id,
        name: user.name || c.name,
        email: user.email,
        phone: user.phone,
        contactId: c.id,
        contactIds: [c.id],
        contactName: c.name,
        lastSeenAt: user.last_seen_at || null,
        hasLoggedIn: !!user.last_seen_at,
        termsAccepted: !!user.terms_accepted_at,
        online: isUserOnline(user.id),
        accountCreatedAt: user.created_at || null,
      });
    }

    const items = [...byUser.values()].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const ta = a.lastSeenAt ? new Date(a.lastSeenAt).getTime() : 0;
      const tb = b.lastSeenAt ? new Date(b.lastSeenAt).getTime() : 0;
      return tb - ta;
    });

    res.json({
      items,
      totals: {
        withAccess: items.length,
        online: items.filter((i) => i.online).length,
        everLoggedIn: items.filter((i) => i.hasLoggedIn).length,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar actividad de clientes' });
  }
});

router.get('/engomado-colors', (_req, res) => {
  res.json(ENGOMADO_COLORS);
});

router.patch('/contacts/:id', async (req, res) => {
  try {
    const {
      name, email, phone, whatsapp, notes, residenceState, peritoId,
      rfc, razonSocial, accountHolder, jobTitle,
      fiscalStreet, fiscalExtNumber, fiscalIntNumber, fiscalColony,
      fiscalZip, fiscalCity, fiscalCountry,
    } = req.body;
    const pipeline = pipelineForRole(req.user.role);
    const contact = await get(
      'SELECT id, perito_id, person_type FROM contacts WHERE id = ? AND user_id = ? AND pipeline = ?',
      [req.params.id, req.orgId, pipeline],
    );
    if (!contact) return res.status(404).json({ error: 'Contacto no encontrado' });

    const sets = [
      'name = COALESCE(?, name)',
      'email = COALESCE(?, email)',
      'phone = COALESCE(?, phone)',
      'whatsapp = COALESCE(?, whatsapp)',
      'notes = COALESCE(?, notes)',
      'residence_state = COALESCE(?, residence_state)',
      'updated_at = NOW()',
    ];
    const params = [name, email?.toLowerCase(), phone, whatsapp, notes, residenceState];

    if (contact.person_type === 'moral') {
      const moralMap = [
        ['rfc', rfc != null ? String(rfc).trim().toUpperCase() : undefined],
        ['razon_social', razonSocial],
        ['account_holder', accountHolder],
        ['job_title', jobTitle],
        ['fiscal_street', fiscalStreet],
        ['fiscal_ext_number', fiscalExtNumber],
        ['fiscal_int_number', fiscalIntNumber],
        ['fiscal_colony', fiscalColony],
        ['fiscal_zip', fiscalZip],
        ['fiscal_city', fiscalCity],
        ['fiscal_country', fiscalCountry],
      ];
      for (const [col, val] of moralMap) {
        if (val !== undefined) {
          sets.push(`${col} = ?`);
          params.push(val?.trim?.() ? String(val).trim() : (val || null));
        }
      }
    }

    let nextPeritoId = contact.perito_id || null;
    if (peritoId !== undefined && req.user.role === 'gestor') {
      if (req.user.parent_id) {
        return res.status(403).json({ error: 'Solo el titular puede asignar perito al cliente' });
      }
      if (peritoId) {
        const perito = await get(
          "SELECT id FROM users WHERE id = ? AND role = 'perito' AND parent_id = ?",
          [peritoId, req.orgId],
        );
        if (!perito) return res.status(400).json({ error: 'Perito no válido' });
        sets.push('perito_id = ?', 'perito_assigned_at = NOW()');
        params.push(peritoId);
        nextPeritoId = peritoId;
      } else {
        sets.push('perito_id = NULL', 'perito_assigned_at = NULL');
        nextPeritoId = null;
      }
    }

    params.push(req.params.id, req.orgId, pipeline);
    await run(
      `UPDATE contacts SET ${sets.join(', ')} WHERE id = ? AND user_id = ? AND pipeline = ?`,
      params,
    );

    if (peritoId !== undefined && req.user.role === 'gestor' && !req.user.parent_id) {
      await syncContactPeritoToDeals(req.params.id, req.orgId, nextPeritoId);
    }

    const row = await get(
      `SELECT c.*, per.name AS perito_name
       FROM contacts c
       LEFT JOIN users per ON per.id = c.perito_id
       WHERE c.id = ?`,
      [req.params.id],
    );
    res.json(contactRow(row));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar contacto' });
  }
});

router.post('/contacts/:id/client-access', async (req, res) => {
  try {
    if (req.user.role !== 'gestor') return res.status(403).json({ error: 'No autorizado' });
    const pipeline = pipelineForRole(req.user.role);
    const contact = await get(
      'SELECT id, name, email, phone, whatsapp FROM contacts WHERE id = ? AND user_id = ? AND pipeline = ?',
      [req.params.id, req.orgId, pipeline],
    );
    if (!contact) return res.status(404).json({ error: 'Contacto no encontrado' });

    const phoneRaw = contact.phone || contact.whatsapp || '';
    if (phoneRaw && !normalizeMxPhone(phoneRaw) && !contact.email) {
      return res.status(400).json({ error: 'Teléfono inválido. Usa 10 dígitos de México o número internacional con lada' });
    }

    const latestDeal = await get(
      'SELECT title FROM crm_deals WHERE contact_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 1',
      [contact.id, req.orgId],
    );
    const gestor = await get('SELECT name FROM gestores WHERE user_id = ?', [req.orgId]);
    const access = await ensureClientUser({
      clientName: contact.name,
      clientEmail: contact.email,
      clientPhone: phoneRaw,
      gestorUserId: req.orgId,
      gestorName: gestor?.name,
      serviceName: latestDeal?.title || 'Trámite vehicular',
      resetPassword: !!req.body?.reset,
    });
    if (!access) {
      return res.status(400).json({ error: 'Agrega un teléfono válido (México o internacional con lada) o un correo para crear el usuario' });
    }
    res.json(access);
  } catch (err) {
    console.error('contact client-access:', err);
    res.status(500).json({ error: err.message || 'No se pudo crear el acceso del cliente' });
  }
});

/** Solo Trámites Vehiculares de México puede abrir el panel de un cliente. */
const CLIENT_IMPERSONATE_SLUGS = String(
  process.env.CLIENT_PROMO_BANNER_GESTOR_SLUG || 'tramites-vehiculares-de-mexico',
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

async function findClientUserForContact(contact) {
  const email = String(contact?.email || '').trim().toLowerCase();
  if (email && !isInternalClientEmail(email)) {
    const byEmail = await get("SELECT * FROM users WHERE role = 'cliente' AND email = ?", [email]);
    if (byEmail) return byEmail;
  }
  const phone = normalizeMxPhone(contact?.phone || contact?.whatsapp || '');
  if (!phone) return null;
  return get("SELECT * FROM users WHERE role = 'cliente' AND phone = ?", [phone]);
}

router.post('/contacts/:id/impersonate', async (req, res) => {
  try {
    if (req.user.role !== 'gestor') return res.status(403).json({ error: 'No autorizado' });

    const gestorProfile = await get('SELECT slug, name FROM gestores WHERE user_id = ?', [req.orgId]);
    if (!gestorProfile?.slug || !CLIENT_IMPERSONATE_SLUGS.includes(gestorProfile.slug)) {
      return res.status(403).json({ error: 'No autorizado' });
    }

    const pipeline = pipelineForRole(req.user.role);
    const contact = await get(
      'SELECT id, name, email, phone, whatsapp FROM contacts WHERE id = ? AND user_id = ? AND pipeline = ?',
      [req.params.id, req.orgId, pipeline],
    );
    if (!contact) return res.status(404).json({ error: 'Contacto no encontrado' });

    const client = await findClientUserForContact(contact);
    if (!client) {
      return res.status(400).json({
        error: 'Este contacto aún no tiene acceso al panel. Crea su usuario primero.',
      });
    }
    if (client.status === 'deactivated') {
      return res.status(400).json({ error: 'La cuenta del cliente está desactivada' });
    }

    const { password_hash, ...safe } = client;
    if (safe.permissions && typeof safe.permissions === 'string') {
      try { safe.permissions = JSON.parse(safe.permissions); } catch { /* ignore */ }
    }
    safe.needsLegalAcceptance = false;
    safe.impersonatedBy = req.user.id;
    safe.impersonatorName = req.user.name || gestorProfile.name || '';

    const token = signToken(safe, {
      impersonatedBy: req.user.id,
      impersonatorName: safe.impersonatorName,
    });

    res.json({ token, user: safe });
  } catch (err) {
    console.error('contact impersonate:', err);
    res.status(500).json({ error: 'No se pudo abrir el panel del cliente' });
  }
});

router.delete('/contacts/:id', async (req, res) => {
  try {
    if (isConcesionariaStaff(req.user)) {
      return res.status(403).json({ error: 'No tienes permiso para eliminar clientes' });
    }
    const uid = req.orgId;
    const pipeline = pipelineForRole(req.user.role);
    const contact = await get(
      'SELECT id FROM contacts WHERE id = ? AND user_id = ? AND pipeline = ?',
      [req.params.id, uid, pipeline],
    );
    if (!contact) return res.status(404).json({ error: 'Cliente no encontrado' });

    // crm_deals cae en cascada con el contacto, así que borrar trámites exige confirmación explícita (?withDeals=1).
    const deals = await query('SELECT id FROM crm_deals WHERE contact_id = ? AND user_id = ?', [contact.id, uid]);
    const withDeals = req.query.withDeals === '1';
    if (deals.length > 0 && !withDeals) {
      return res.status(409).json({
        error: `Este cliente tiene ${deals.length} trámite(s). Confirma que también quieres borrarlos.`,
        dealCount: deals.length,
      });
    }

    for (const d of deals) {
      await deleteDealCascade(d.id);
    }
    await run('DELETE FROM contacts WHERE id = ? AND user_id = ?', [contact.id, uid]);
    res.json({ ok: true, deletedDeals: deals.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al eliminar cliente' });
  }
});

router.post('/contacts/:id/vehicles', async (req, res) => {
  try {
    const uid = req.orgId;
    const {
      plate, state, engomadoColor, vehicleNotes, make, model, year,
      insuranceExpiry, tenenciaStatus, verificationHologram, nextVerificationDate,
      circulationCardName, vehicleType,
    } = req.body;
    const pipeline = pipelineForRole(req.user.role);
    const contact = await get('SELECT id FROM contacts WHERE id = ? AND user_id = ? AND pipeline = ?', [req.params.id, uid, pipeline]);
    if (!contact) return res.status(404).json({ error: 'Contacto no encontrado' });

    const tenenciaVal = ['si', 'no', 'pendiente'].includes(tenenciaStatus) ? tenenciaStatus : null;
    const vType = normalizeVehicleType(vehicleType);
    const id = uuid();
    await run(`
      INSERT INTO contact_vehicles (
        id, contact_id, user_id, plate, circulation_card_name, make, model, year, vehicle_type, state, engomado_color, vehicle_notes,
        insurance_expiry, tenencia_2026, tenencia_year, verification_hologram, next_verification_date
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      id, req.params.id, uid,
      String(plate || '').trim().toUpperCase(),
      circulationCardName?.trim() || null,
      make?.trim() || null,
      model?.trim() || null,
      year != null && year !== '' ? Number(year) : null,
      vType,
      state || null,
      engomadoColor || null,
      vehicleNotes || null,
      insuranceExpiry && String(insuranceExpiry).trim() ? String(insuranceExpiry).slice(0, 10) : null,
      tenenciaVal,
      tenenciaVal ? new Date().getFullYear() : null,
      normalizeVerificationHologram(verificationHologram),
      normalizeNextVerificationDate(nextVerificationDate),
    ]);

    const row = await get('SELECT * FROM contact_vehicles WHERE id = ?', [id]);
    res.status(201).json(vehicleRowWithVerification(row));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al agregar vehículo' });
  }
});

router.patch('/contact-vehicles/:id', async (req, res) => {
  try {
    const uid = req.orgId;
    const {
      plate, state, engomadoColor, vehicleNotes, make, model, year,
      insuranceExpiry, tenenciaStatus, verificationHologram, nextVerificationDate,
      circulationCardName, vehicleType,
    } = req.body;
    const insExpiry = insuranceExpiry !== undefined
      ? (insuranceExpiry && String(insuranceExpiry).trim() ? String(insuranceExpiry).slice(0, 10) : null)
      : undefined;
    const tenencia = tenenciaStatus !== undefined
      ? (['si', 'no', 'pendiente'].includes(tenenciaStatus) ? tenenciaStatus : null)
      : undefined;
    const tenenciaYear = tenencia !== undefined ? (tenencia ? new Date().getFullYear() : null) : undefined;
    const hologram = verificationHologram !== undefined
      ? normalizeVerificationHologram(verificationHologram)
      : undefined;
    const nextVerDate = nextVerificationDate !== undefined
      ? normalizeNextVerificationDate(nextVerificationDate)
      : undefined;
    const circName = circulationCardName !== undefined
      ? (circulationCardName && String(circulationCardName).trim() ? String(circulationCardName).trim() : null)
      : undefined;
    const vType = vehicleType !== undefined ? normalizeVehicleType(vehicleType) : undefined;
    const result = await run(`
      UPDATE contact_vehicles SET
        plate = COALESCE(?, plate),
        make = COALESCE(?, make),
        model = COALESCE(?, model),
        year = COALESCE(?, year),
        vehicle_type = ${vType !== undefined ? '?' : 'vehicle_type'},
        state = COALESCE(?, state),
        engomado_color = COALESCE(?, engomado_color),
        vehicle_notes = COALESCE(?, vehicle_notes),
        insurance_expiry = ${insExpiry !== undefined ? '?' : 'insurance_expiry'},
        tenencia_2026 = ${tenencia !== undefined ? '?' : 'tenencia_2026'},
        tenencia_year = ${tenenciaYear !== undefined ? '?' : 'tenencia_year'},
        verification_hologram = ${hologram !== undefined ? '?' : 'verification_hologram'},
        next_verification_date = ${nextVerDate !== undefined ? '?' : 'next_verification_date'},
        circulation_card_name = ${circName !== undefined ? '?' : 'circulation_card_name'},
        updated_at = NOW()
      WHERE id = ? AND user_id = ?
    `, [
      plate ? String(plate).trim().toUpperCase() : null,
      make ?? null,
      model ?? null,
      year != null && year !== '' ? Number(year) : null,
      ...(vType !== undefined ? [vType] : []),
      state ?? null,
      engomadoColor ?? null,
      vehicleNotes ?? null,
      ...(insExpiry !== undefined ? [insExpiry] : []),
      ...(tenencia !== undefined ? [tenencia] : []),
      ...(tenenciaYear !== undefined ? [tenenciaYear] : []),
      ...(hologram !== undefined ? [hologram] : []),
      ...(nextVerDate !== undefined ? [nextVerDate] : []),
      ...(circName !== undefined ? [circName] : []),
      req.params.id,
      uid,
    ]);

    if (!result.affectedRows) return res.status(404).json({ error: 'Vehículo no encontrado' });
    const row = await get('SELECT * FROM contact_vehicles WHERE id = ?', [req.params.id]);
    res.json(vehicleRowWithVerification(row));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar vehículo' });
  }
});

function vehicleDocumentRow(row) {
  return {
    id: row.id,
    vehicleId: row.vehicle_id,
    label: row.label,
    fileName: row.file_name,
    fileUrl: row.file_url,
    createdAt: row.created_at,
  };
}

/**
 * Copia papeles faltantes desde otras gestorías del mismo cliente/auto
 * (mismo email/teléfono + misma placa o MMY sin placa) hacia los vehículos de esta org.
 */
async function syncVehicleDocumentsFromClientSiblings(orgUserId, vehicles) {
  if (!vehicles?.length) return;
  for (const vehicle of vehicles) {
    try {
      const contact = await get('SELECT email, phone, whatsapp FROM contacts WHERE id = ?', [vehicle.contact_id]);
      if (!contact) continue;

      const email = String(contact.email || '').trim().toLowerCase();
      const phoneDigits = String(contact.phone || contact.whatsapp || '').replace(/\D/g, '');
      if (!email && phoneDigits.length < 7) continue;

      const plate = String(vehicle.plate || '').trim().toUpperCase();
      const identityClauses = [];
      const identityParams = [];
      if (email) {
        identityClauses.push('LOWER(IFNULL(c.email,\'\')) = ?');
        identityParams.push(email);
      }
      if (phoneDigits.length >= 7) {
        identityClauses.push(
          `REPLACE(REPLACE(REPLACE(IFNULL(c.phone, c.whatsapp), ' ', ''), '-', ''), '+', '') LIKE ?`,
        );
        identityParams.push(`%${phoneDigits.slice(-10)}`);
      }

      let vehicleMatchSql;
      const vehicleMatchParams = [];
      if (plate) {
        vehicleMatchSql = `UPPER(IFNULL(cv.plate,'')) = ?`;
        vehicleMatchParams.push(plate);
      } else {
        vehicleMatchSql = `IFNULL(cv.plate,'') = '' AND IFNULL(cv.make,'') = ? AND IFNULL(cv.model,'') = ? AND IFNULL(cv.year,0) = ?`;
        vehicleMatchParams.push(vehicle.make || '', vehicle.model || '', Number(vehicle.year) || 0);
      }

      const siblings = await query(
        `SELECT cv.id, cv.user_id
         FROM contact_vehicles cv
         JOIN contacts c ON c.id = cv.contact_id
         WHERE (${identityClauses.join(' OR ')})
           AND ${vehicleMatchSql}`,
        [...identityParams, ...vehicleMatchParams],
      );
      if (siblings.length < 2) continue;

      const ids = siblings.map((s) => s.id);
      const placeholders = ids.map(() => '?').join(',');
      const docs = await query(
        `SELECT * FROM contact_vehicle_documents WHERE vehicle_id IN (${placeholders})`,
        ids,
      );
      if (!docs.length) continue;

      const localUrls = new Set(
        docs.filter((d) => d.vehicle_id === vehicle.id).map((d) => String(d.file_url || '')),
      );

      for (const doc of docs) {
        const url = String(doc.file_url || '');
        if (!url || doc.vehicle_id === vehicle.id || localUrls.has(url)) continue;
        const docId = uuid();
        await run(
          `INSERT INTO contact_vehicle_documents (id, vehicle_id, user_id, uploaded_by_user_id, label, file_name, file_url)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            docId,
            vehicle.id,
            orgUserId,
            doc.uploaded_by_user_id || null,
            doc.label,
            doc.file_name,
            doc.file_url,
          ],
        );
        localUrls.add(url);
      }
    } catch (err) {
      console.error('syncVehicleDocumentsFromClientSiblings', vehicle.id, err);
    }
  }
}

router.post('/contact-vehicles/:id/documents', async (req, res) => {
  try {
    const uid = req.orgId;
    const { fileName, fileUrl, label } = req.body;
    if (!fileName || !fileUrl) {
      return res.status(400).json({ error: 'Faltan datos del documento' });
    }

    const vehicle = await get(
      'SELECT id FROM contact_vehicles WHERE id = ? AND user_id = ?',
      [req.params.id, uid],
    );
    if (!vehicle) return res.status(404).json({ error: 'Vehículo no encontrado' });

    const docId = uuid();
    await run(`
      INSERT INTO contact_vehicle_documents (id, vehicle_id, user_id, label, file_name, file_url)
      VALUES (?, ?, ?, ?, ?, ?)
    `, [
      docId,
      req.params.id,
      uid,
      label?.trim() || null,
      fileName,
      fileUrl,
    ]);

    const row = await get('SELECT * FROM contact_vehicle_documents WHERE id = ?', [docId]);
    res.status(201).json(vehicleDocumentRow(row));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al agregar documento' });
  }
});

router.patch('/contact-vehicle-documents/:id', async (req, res) => {
  try {
    const uid = req.orgId;
    const { label } = req.body;
    if (!label?.trim()) {
      return res.status(400).json({ error: 'Indica una etiqueta para el documento' });
    }

    const result = await run(
      'UPDATE contact_vehicle_documents SET label = ? WHERE id = ? AND user_id = ?',
      [label.trim(), req.params.id, uid],
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Documento no encontrado' });

    const row = await get('SELECT * FROM contact_vehicle_documents WHERE id = ?', [req.params.id]);
    res.json(vehicleDocumentRow(row));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar etiqueta' });
  }
});

router.delete('/contact-vehicle-documents/:id', async (req, res) => {
  try {
    const uid = req.orgId;
    const result = await run(
      'DELETE FROM contact_vehicle_documents WHERE id = ? AND user_id = ?',
      [req.params.id, uid],
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Documento no encontrado' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al eliminar documento' });
  }
});

router.delete('/contact-vehicles/:id', async (req, res) => {
  try {
    const result = await run(
      'DELETE FROM contact_vehicles WHERE id = ? AND user_id = ?',
      [req.params.id, req.orgId],
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Vehículo no encontrado' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al eliminar vehículo' });
  }
});

/** Resuelve el usuario cliente ligado a un contacto (correo o teléfono). */
async function resolveClientUserForContact(contact) {
  const email = String(contact?.email || '').trim().toLowerCase();
  if (email && !isInternalClientEmail(email)) {
    const byEmail = await get("SELECT id, name, email, phone FROM users WHERE role = 'cliente' AND email = ?", [email]);
    if (byEmail) return byEmail;
  }
  const phone = normalizeMxPhone(contact?.phone || contact?.whatsapp);
  if (phone) {
    return get("SELECT id, name, email, phone FROM users WHERE role = 'cliente' AND phone = ?", [phone]);
  }
  return null;
}

router.get('/contacts/:id/wallet', async (req, res) => {
  try {
    if (req.user.role !== 'gestor') return res.status(403).json({ error: 'No autorizado' });
    const pipeline = pipelineForRole(req.user.role);
    const contact = await get(
      'SELECT id, name, email, phone, whatsapp FROM contacts WHERE id = ? AND user_id = ? AND pipeline = ?',
      [req.params.id, req.orgId, pipeline],
    );
    if (!contact) return res.status(404).json({ error: 'Contacto no encontrado' });
    const client = await resolveClientUserForContact(contact);
    if (!client) return res.json({ clientUserId: null, documents: [] });
    const docs = await query(
      'SELECT * FROM client_wallet_documents WHERE user_id = ? ORDER BY created_at DESC',
      [client.id],
    );
    res.json({ clientUserId: client.id, documents: docs });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar documentos del cliente' });
  }
});

router.post('/contacts/:id/wallet', async (req, res) => {
  try {
    if (req.user.role !== 'gestor') return res.status(403).json({ error: 'No autorizado' });
    const { label, category, fileUrl, notes } = req.body || {};
    if (!label?.trim() || !fileUrl) {
      return res.status(400).json({ error: 'Nombre y archivo requeridos' });
    }
    const pipeline = pipelineForRole(req.user.role);
    const contact = await get(
      'SELECT id, name, email, phone, whatsapp FROM contacts WHERE id = ? AND user_id = ? AND pipeline = ?',
      [req.params.id, req.orgId, pipeline],
    );
    if (!contact) return res.status(404).json({ error: 'Contacto no encontrado' });

    let client = await resolveClientUserForContact(contact);
    if (!client) {
      const access = await ensureClientUser({
        clientName: contact.name,
        clientEmail: contact.email,
        clientPhone: contact.phone || contact.whatsapp,
        gestorUserId: req.orgId,
        gestorName: null,
        serviceName: 'Documentos',
      });
      if (!access?.userId) {
        return res.status(400).json({ error: 'El contacto necesita teléfono o correo para guardar en su cartera' });
      }
      client = { id: access.userId };
    }

    const id = uuid();
    await run(
      `INSERT INTO client_wallet_documents (id, user_id, label, category, file_url, notes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, client.id, label.trim(), category?.trim() || 'Otro', fileUrl, notes?.trim() || null],
    );
    const doc = await get('SELECT * FROM client_wallet_documents WHERE id = ?', [id]);
    res.status(201).json(doc);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Error al guardar documento del cliente' });
  }
});

router.delete('/contacts/:id/wallet/:docId', async (req, res) => {
  try {
    if (req.user.role !== 'gestor') return res.status(403).json({ error: 'No autorizado' });
    const pipeline = pipelineForRole(req.user.role);
    const contact = await get(
      'SELECT id, name, email, phone, whatsapp FROM contacts WHERE id = ? AND user_id = ? AND pipeline = ?',
      [req.params.id, req.orgId, pipeline],
    );
    if (!contact) return res.status(404).json({ error: 'Contacto no encontrado' });
    const client = await resolveClientUserForContact(contact);
    if (!client) return res.status(404).json({ error: 'Documento no encontrado' });
    const doc = await get(
      'SELECT id FROM client_wallet_documents WHERE id = ? AND user_id = ?',
      [req.params.docId, client.id],
    );
    if (!doc) return res.status(404).json({ error: 'Documento no encontrado' });
    await run('DELETE FROM client_wallet_documents WHERE id = ?', [req.params.docId]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al eliminar documento de la cartera' });
  }
});

router.get('/templates', async (req, res) => {
  try {
    await ensureDefaultTemplates(req.orgId, req.user.role);
    const category = dealTypeForRole(req.user.role) === 'tramite' ? 'tramite' : 'venta';
    const rows = await query(
      'SELECT id, name, content, template_category as templateCategory, created_at as createdAt FROM message_templates WHERE user_id = ? AND template_category = ? ORDER BY name',
      [req.orgId, category],
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Error al cargar plantillas' });
  }
});

router.post('/templates', async (req, res) => {
  try {
    const { name, content } = req.body;
    if (!name || !content) return res.status(400).json({ error: 'Nombre y contenido requeridos' });
    const category = dealTypeForRole(req.user.role) === 'tramite' ? 'tramite' : 'venta';
    const id = uuid();
    await run(
      'INSERT INTO message_templates (id, user_id, name, content, template_category) VALUES (?, ?, ?, ?, ?)',
      [id, req.orgId, name, content, category],
    );
    res.status(201).json({ id, name, content, templateCategory: category });
  } catch (err) {
    res.status(500).json({ error: 'Error al crear plantilla' });
  }
});

router.delete('/templates/:id', async (req, res) => {
  try {
    const result = await run(
      'DELETE FROM message_templates WHERE id = ? AND user_id = ?',
      [req.params.id, req.orgId],
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Plantilla no encontrada' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al eliminar plantilla' });
  }
});

router.get('/tasks', async (req, res) => {
  try {
    const access = dealAccessFilter(req.user);
    const rows = await query(`
      SELECT t.*, d.title as deal_title, c.name as contact_name
      FROM crm_tasks t
      JOIN crm_deals d ON d.id = t.deal_id
      JOIN contacts c ON c.id = d.contact_id
      WHERE t.user_id = ? AND t.completed = 0${access.sql}
      ORDER BY t.due_at ASC
    `, [req.orgId, ...access.params]);
    res.json(rows.map(taskRow));
  } catch (err) {
    res.status(500).json({ error: 'Error al cargar tareas' });
  }
});

router.post('/deals/:id/tasks', async (req, res) => {
  try {
    const uid = req.orgId;
    const { title, dueAt } = req.body;
    if (!title?.trim() || !dueAt) {
      return res.status(400).json({ error: 'Título y fecha requeridos' });
    }
    const deal = await loadDealForRequest(req, req.params.id);
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    const id = uuid();
    await run(
      'INSERT INTO crm_tasks (id, deal_id, user_id, title, due_at) VALUES (?, ?, ?, ?, ?)',
      [id, req.params.id, uid, title.trim(), dueAt],
    );
    res.status(201).json({ id, title: title.trim(), dueAt, completed: false });
  } catch (err) {
    res.status(500).json({ error: 'Error al crear tarea' });
  }
});

router.patch('/tasks/:id', async (req, res) => {
  try {
    const { completed, title, dueAt } = req.body;
    const sets = [];
    const params = [];
    if (completed !== undefined) { sets.push('completed = ?'); params.push(completed ? 1 : 0); }
    if (title !== undefined) { sets.push('title = ?'); params.push(title); }
    if (dueAt !== undefined) { sets.push('due_at = ?'); params.push(dueAt); }
    if (!sets.length) return res.status(400).json({ error: 'Nada que actualizar' });

    const access = dealAccessFilter(req.user);
    const task = await get(`
      SELECT t.id FROM crm_tasks t
      JOIN crm_deals d ON d.id = t.deal_id
      WHERE t.id = ? AND t.user_id = ?${access.sql}
    `, [req.params.id, req.orgId, ...access.params]);
    if (!task) return res.status(404).json({ error: 'Tarea no encontrada' });

    params.push(req.params.id, req.orgId);
    const result = await run(
      `UPDATE crm_tasks SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
      params,
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Tarea no encontrada' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al actualizar tarea' });
  }
});

router.delete('/tasks/:id', async (req, res) => {
  try {
    const access = dealAccessFilter(req.user);
    const task = await get(`
      SELECT t.id FROM crm_tasks t
      JOIN crm_deals d ON d.id = t.deal_id
      WHERE t.id = ? AND t.user_id = ?${access.sql}
    `, [req.params.id, req.orgId, ...access.params]);
    if (!task) return res.status(404).json({ error: 'Tarea no encontrada' });

    const result = await run('DELETE FROM crm_tasks WHERE id = ? AND user_id = ?', [req.params.id, req.orgId]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Tarea no encontrada' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al eliminar tarea' });
  }
});

// --- FASE 3.1: COTIZACIONES ---

function parseQuoteRow(r) {
  return {
    ...r,
    items: parseJsonArray(r.items),
    includes_list: parseChecklist(r.includes_list),
    requirements_list: parseChecklist(r.requirements_list),
    bonus_list: parseChecklist(r.bonus_list),
    serviceImageUrl: r.service_image_url || null,
  };
}

router.get('/quote-templates', async (req, res) => {
  try {
    const templates = await getUserQuoteTemplates(req.orgId);
    res.json(templates);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener plantillas de cotización' });
  }
});

router.put('/quote-templates', async (req, res) => {
  try {
    const { includes, requirements, bonus } = req.body;
    await syncUserQuoteTemplates(req.orgId, {
      includes: checklistFromTexts(includes || []),
      requirements: checklistFromTexts(requirements || []),
      bonus: checklistFromTexts(bonus || []),
    });
    const templates = await getUserQuoteTemplates(req.orgId);
    res.json(templates);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al guardar plantillas de cotización' });
  }
});

router.get('/deals/:id/quote-bootstrap', async (req, res) => {
  try {
    const uid = req.orgId;
    const deal = await loadDealForRequest(req, req.params.id, { select: 'id, title, estimated_value' });
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    const templates = await getUserQuoteTemplates(uid);
    const gestor = await get('SELECT id FROM gestores WHERE user_id = ?', [uid]);
    let service = null;
    if (gestor?.id && deal.title) {
      service = await get(
        'SELECT required_documents, includes, bonus, price FROM gestor_services WHERE gestor_id = ? AND name = ? LIMIT 1',
        [gestor.id, deal.title],
      );
    }

    const serviceReqs = parseJsonArray(service?.required_documents);
    const serviceIncludes = parseJsonArray(service?.includes);
    const serviceBonus = parseJsonArray(service?.bonus);

    res.json({
      templates,
      service: service
        ? {
            required_documents: serviceReqs,
            includes: serviceIncludes,
            bonus: serviceBonus,
            price: service.price,
          }
        : null,
      defaults: {
        includes: checklistFromTexts(mergeTemplateLists(serviceIncludes, templates.includes)),
        requirements: checklistFromTexts(mergeTemplateLists(serviceReqs, templates.requirements)),
        bonus: checklistFromTexts(mergeTemplateLists(serviceBonus, templates.bonus)),
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar datos de cotización' });
  }
});

router.get('/deals/:id/quotes', async (req, res) => {
  try {
    const uid = req.orgId;
    const deal = await loadDealForRequest(req, req.params.id, { select: 'id' });
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    const rows = await query(`
      SELECT * FROM crm_quotes 
      WHERE deal_id = ? AND user_id = ? 
      ORDER BY created_at DESC
    `, [req.params.id, uid]);
    
    const parsed = rows.map(parseQuoteRow);
    res.json(parsed);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al listar cotizaciones' });
  }
});

async function syncQuoteDealAndContact(dealId, uid, body) {
  const {
    dealTitle,
    estimatedValue,
    downPayment,
    tradeInValue,
    termMonths,
    clientName,
    clientEmail,
    clientPhone,
  } = body;

  const dealSets = ['updated_at = NOW()'];
  const dealParams = [];
  if (dealTitle !== undefined) { dealSets.push('title = ?'); dealParams.push(dealTitle); }
  if (estimatedValue !== undefined) { dealSets.push('estimated_value = ?'); dealParams.push(estimatedValue); }
  if (downPayment !== undefined) { dealSets.push('down_payment = ?'); dealParams.push(downPayment); }
  if (tradeInValue !== undefined) { dealSets.push('trade_in_value = ?'); dealParams.push(tradeInValue); }
  if (termMonths !== undefined) { dealSets.push('term_months = ?'); dealParams.push(termMonths); }
  if (dealSets.length > 1) {
    dealParams.push(dealId, uid);
    await run(`UPDATE crm_deals SET ${dealSets.join(', ')} WHERE id = ? AND user_id = ?`, dealParams);
  }

  if (clientName !== undefined || clientEmail !== undefined || clientPhone !== undefined) {
    const deal = await get('SELECT contact_id FROM crm_deals WHERE id = ? AND user_id = ?', [dealId, uid]);
    if (deal?.contact_id) {
      await run(`
        UPDATE contacts SET
          name = COALESCE(?, name),
          email = COALESCE(?, email),
          phone = COALESCE(?, phone),
          updated_at = NOW()
        WHERE id = ? AND user_id = ?
      `, [
        clientName ?? null,
        clientEmail !== undefined ? String(clientEmail).toLowerCase() : null,
        clientPhone ?? null,
        deal.contact_id,
        uid,
      ]);
    }
  }
}

router.post('/deals/:id/quotes', async (req, res) => {
  try {
    const uid = req.orgId;
    const {
      items,
      total,
      validUntil,
      downPayment,
      tradeInValue,
      termMonths,
      dealTitle,
      estimatedValue,
      clientName,
      clientEmail,
      clientPhone,
      includesList,
      requirementsList,
      bonusList,
    } = req.body;
    
    const deal = await loadDealForRequest(req, req.params.id, { select: 'id' });
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    await syncQuoteDealAndContact(req.params.id, uid, {
      dealTitle,
      estimatedValue,
      downPayment,
      tradeInValue,
      termMonths,
      clientName,
      clientEmail,
      clientPhone,
    });

    const quoteId = uuid();
    const vUntil = validUntil || new Date(Date.now() + 15 * 86400000).toISOString().slice(0,19).replace('T', ' ');

    await run(`
      INSERT INTO crm_quotes (id, deal_id, user_id, items, total, valid_until, status, includes_list, requirements_list, bonus_list, service_image_url)
      VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)
    `, [
      quoteId,
      req.params.id,
      uid,
      JSON.stringify(items || []),
      total || 0,
      vUntil,
      JSON.stringify(includesList || []),
      JSON.stringify(requirementsList || []),
      JSON.stringify(bonusList || []),
      req.body?.serviceImageUrl || null,
    ]);

    if (includesList || requirementsList || bonusList) {
      await syncUserQuoteTemplates(uid, {
        includes: includesList || [],
        requirements: requirementsList || [],
        bonus: bonusList || [],
      });
    }

    res.status(201).json({ id: quoteId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al crear cotización' });
  }
});

router.patch('/quotes/:id', async (req, res) => {
  try {
    const uid = req.orgId;
    const quote = await get('SELECT * FROM crm_quotes WHERE id = ? AND user_id = ?', [req.params.id, uid]);
    if (!quote) return res.status(404).json({ error: 'Cotización no encontrada' });

    const {
      items,
      total,
      validUntil,
      downPayment,
      tradeInValue,
      termMonths,
      dealTitle,
      estimatedValue,
      clientName,
      clientEmail,
      clientPhone,
      includesList,
      requirementsList,
      bonusList,
      serviceImageUrl,
    } = req.body;

    await syncQuoteDealAndContact(quote.deal_id, uid, {
      dealTitle,
      estimatedValue,
      downPayment,
      tradeInValue,
      termMonths,
      clientName,
      clientEmail,
      clientPhone,
    });

    const sets = ['updated_at = NOW()'];
    const params = [];
    if (items !== undefined) {
      sets.push('items = ?');
      params.push(JSON.stringify(items));
    }
    if (total !== undefined) {
      sets.push('total = ?');
      params.push(total);
    }
    if (validUntil !== undefined) {
      sets.push('valid_until = ?');
      params.push(validUntil);
    }
    if (includesList !== undefined) {
      sets.push('includes_list = ?');
      params.push(JSON.stringify(includesList));
    }
    if (requirementsList !== undefined) {
      sets.push('requirements_list = ?');
      params.push(JSON.stringify(requirementsList));
    }
    if (bonusList !== undefined) {
      sets.push('bonus_list = ?');
      params.push(JSON.stringify(bonusList));
    }
    if (serviceImageUrl !== undefined) {
      sets.push('service_image_url = ?');
      params.push(serviceImageUrl || null);
    }
    params.push(req.params.id, uid);
    await run(`UPDATE crm_quotes SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, params);

    if (includesList !== undefined || requirementsList !== undefined || bonusList !== undefined) {
      await syncUserQuoteTemplates(uid, {
        includes: includesList ?? parseChecklist(quote.includes_list),
        requirements: requirementsList ?? parseChecklist(quote.requirements_list),
        bonus: bonusList ?? parseChecklist(quote.bonus_list),
      });
    }

    const updated = await get('SELECT * FROM crm_quotes WHERE id = ?', [req.params.id]);
    res.json(parseQuoteRow(updated));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar cotización' });
  }
});

/** Cotización ad-hoc: PDF sin trámite ni contacto registrado (desde Plantilla PDF). */
router.post('/quotes/adhoc-pdf', async (req, res) => {
  try {
    const uid = req.orgId;
    const {
      clientName,
      clientPhone,
      clientEmail,
      title,
      total,
      validDays = 7,
      includes,
      requirements,
      bonus,
      items,
      downPayment,
      termMonths,
      serviceImageUrl,
    } = req.body || {};

    const name = String(clientName || '').trim();
    const dealTitle = String(title || '').trim();
    if (!name) return res.status(400).json({ error: 'Indica el nombre del cliente' });
    if (!dealTitle) return res.status(400).json({ error: 'Indica el trámite o vehículo' });

    const normalizeItems = (val) => {
      if (!Array.isArray(val)) return [];
      return val
        .map((item) => {
          const label = String(item?.label || item?.name || item?.text || '').trim();
          if (!label) return null;
          const raw = Number(item?.price ?? item?.amount) || 0;
          const op = item?.op === 'subtract' || item?.sign === -1 || raw < 0 ? 'subtract' : 'add';
          const quantity = Math.max(1, Math.round(Number(item?.quantity ?? item?.qty) || 1));
          const storedPrice = Math.abs(raw);
          const storedUnit = Math.abs(Number(item?.unitPrice ?? item?.unit_price) || 0);
          const unitPrice = storedUnit > 0
            ? storedUnit
            : (quantity > 1 && storedPrice > 0 ? storedPrice / quantity : storedPrice);
          const price = Math.round(quantity * unitPrice * 100) / 100;
          const kind = item?.kind === 'tramite' || item?.role === 'tramite' ? 'tramite' : undefined;
          return { label, name: label, quantity, unitPrice, price, op, ...(kind ? { kind } : {}) };
        })
        .filter(Boolean);
    };

    const amountLines = normalizeItems(items);
    const amountFromLines = amountLines.reduce(
      (sum, line) => (line.op === 'subtract' ? sum - line.price : sum + line.price),
      0,
    );
    const amount = amountLines.length
      ? Math.max(0, Math.round(amountFromLines * 100) / 100)
      : Number(total);
    if (!Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({ error: 'El monto no es válido' });
    }

    const days = Math.min(90, Math.max(1, Number(validDays) || 7));
    const created = new Date();
    const validUntil = new Date(created);
    validUntil.setDate(validUntil.getDate() + days);

    const toChecklist = (val) => {
      if (!Array.isArray(val)) return [];
      return val
        .map((item) => {
          if (typeof item === 'string') return { text: item.trim(), checked: true };
          return { text: String(item?.text || '').trim(), checked: item?.checked !== false };
        })
        .filter((item) => item.text);
    };

    const user = await get('SELECT name, email, logo_url, pdf_settings, role FROM users WHERE id = ?', [uid]);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (user.pdf_settings && typeof user.pdf_settings === 'string') {
      try { user.pdf_settings = JSON.parse(user.pdf_settings); } catch { /* ok */ }
    }

    const folio = uuid().slice(0, 8);
    const deal = {
      title: dealTitle,
      contact_name: name,
      contact_phone: String(clientPhone || '').trim(),
      contact_email: String(clientEmail || '').trim(),
      estimated_value: amount,
      down_payment: Number(downPayment) || 0,
      trade_in_value: 0,
      term_months: Number(termMonths) || 0,
    };
    const quote = {
      id: `adhoc-${folio}`,
      service_image_url: typeof serviceImageUrl === 'string' && serviceImageUrl.trim() ? serviceImageUrl.trim() : null,
      created_at: created.toISOString(),
      valid_until: validUntil.toISOString(),
      total: amount,
      items: amountLines.length
        ? amountLines
        : [{ label: 'Servicio', name: 'Servicio', price: amount, op: 'add' }],
      includes_list: toChecklist(includes),
      requirements_list: toChecklist(requirements),
      bonus_list: toChecklist(bonus),
    };

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="cotizacion_${folio}.pdf"`);
    await generateQuotePdf(deal, quote, user, res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: 'Error al generar la cotización PDF' });
  }
});

router.get('/quotes/:id/pdf', async (req, res) => {
  try {
    const uid = req.orgId;
    const quote = await get('SELECT * FROM crm_quotes WHERE id = ? AND user_id = ?', [req.params.id, uid]);
    if (!quote) return res.status(404).json({ error: 'Cotización no encontrada' });

    const dealRaw = await get(`
      SELECT d.*, c.name as contact_name, c.email as contact_email, 
             c.phone as contact_phone, c.whatsapp as contact_whatsapp 
      FROM crm_deals d 
      JOIN contacts c ON c.id = d.contact_id 
      WHERE d.id = ?
    `, [quote.deal_id]);

    const user = await get('SELECT name, email, logo_url, pdf_settings, role FROM users WHERE id = ?', [uid]);
    
    // Parse pdf_settings if exists
    if (user.pdf_settings && typeof user.pdf_settings === 'string') {
      try { user.pdf_settings = JSON.parse(user.pdf_settings); } catch(e){}
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="cotizacion_${quote.id.split('-')[0]}.pdf"`);

    await generateQuotePdf(dealRaw, quote, user, res);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al generar PDF' });
  }
});

router.post('/quotes/:id/send', async (req, res) => {
  try {
    const uid = req.orgId;
    const quote = await get('SELECT * FROM crm_quotes WHERE id = ? AND user_id = ?', [req.params.id, uid]);
    if (!quote) return res.status(404).json({ error: 'Cotización no encontrada' });

    const dealRaw = await get(`
      SELECT d.*, c.name as contact_name, c.email as contact_email,
             c.phone as contact_phone, c.whatsapp as contact_whatsapp
      FROM crm_deals d
      JOIN contacts c ON c.id = d.contact_id
      WHERE d.id = ? AND d.user_id = ?
    `, [quote.deal_id, uid]);
    if (!dealRaw) return res.status(404).json({ error: 'Trámite no encontrado' });

    const user = await get('SELECT name, email, logo_url, pdf_settings, role FROM users WHERE id = ?', [uid]);
    if (user?.pdf_settings && typeof user.pdf_settings === 'string') {
      try { user.pdf_settings = JSON.parse(user.pdf_settings); } catch { /* sigue sin diseño */ }
    }

    const buffer = await quotePdfBuffer(dealRaw, quote, user);
    fs.mkdirSync(quotesUploadDir, { recursive: true });
    const filename = `cotizacion-${quote.id}.pdf`;
    fs.writeFileSync(path.join(quotesUploadDir, filename), buffer);
    const pdfUrl = `${getFrontendBase()}/uploads/quotes/${filename}`;

    const clientName = dealRaw.contact_name || 'cliente';
    const total = Number(quote.total || dealRaw.estimated_value || 0);
    const totalLabel = total.toLocaleString('es-MX', { style: 'currency', currency: 'MXN', maximumFractionDigits: 0 });
    const summary = `Hola ${clientName}, te comparto la cotización de ${dealRaw.title || 'tu trámite'} por ${totalLabel}. PDF: ${pdfUrl}`;
    const phone = normalizeMxPhone(dealRaw.contact_phone || dealRaw.contact_whatsapp);
    const email = dealRaw.contact_email?.trim().toLowerCase() || '';
    const realEmail = email && !email.endsWith('@clientes.tramitesmx.local') ? email : '';

    let emailed = false;
    if (realEmail) {
      try {
        await sendEmail(
          realEmail,
          `Cotización de ${dealRaw.title || 'tu trámite'}`,
          summary,
          `<p style="color:#a0aec0;font-size:15px;line-height:1.6;">${summary.replace(/\n/g, '<br>')}</p>`,
          uid,
          [{ filename, content: buffer, contentType: 'application/pdf' }],
        );
        emailed = true;
      } catch (err) {
        console.error('send quote email:', err);
      }
    }

    const chatId = uuid();
    await run(
      `INSERT INTO chat_messages (id, deal_id, sender_id, message, file_url, channel)
       VALUES (?, ?, ?, ?, ?, 'client')`,
      [chatId, dealRaw.id, req.user.id, summary, pdfUrl],
    );
    const saved = await get(`
      SELECT m.id, m.sender_id, m.message, m.file_url, m.created_at, m.channel,
             u.name as sender_name, u.role as sender_role
      FROM chat_messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `, [chatId]);
    const notified = await notifyDealClient(dealRaw.id, {
      title: 'Nueva cotización',
      body: `Cotización de ${dealRaw.title || 'tu trámite'} por ${totalLabel}`,
    });
    emitChatMessage(dealRaw.id, { ...saved, channel: 'client' });
    await run(`UPDATE crm_quotes SET status = 'sent', updated_at = NOW() WHERE id = ?`, [quote.id]).catch(() => {});

    res.json({
      emailed,
      notified,
      pdfUrl,
      whatsappUrl: phone ? whatsappMeUrl(phone, summary) : null,
    });
  } catch (err) {
    console.error('send quote:', err);
    res.status(500).json({ error: 'No se pudo enviar la cotización' });
  }
});

// --- FASE 3.2: DOCUMENTOS ---

router.get('/deals/:id/documents', async (req, res) => {
  try {
    const uid = req.orgId;
    const deal = await loadDealForRequest(req, req.params.id, { select: 'id' });
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    const rows = await query(`
      SELECT * FROM crm_documents 
      WHERE deal_id = ? AND user_id = ? 
      ORDER BY created_at DESC
    `, [req.params.id, uid]);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al listar documentos' });
  }
});

router.post('/deals/:id/documents', async (req, res) => {
  try {
    const uid = req.orgId;
    const { fileName, fileUrl, notes, docKind } = req.body;
    
    if (!fileName || !fileUrl) {
      return res.status(400).json({ error: 'Faltan datos del documento' });
    }

    const deal = await loadDealForRequest(req, req.params.id, { select: 'id' });
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    const kind = docKind === 'cotizacion' ? 'cotizacion' : docKind === 'entrega' ? 'entrega' : docKind === 'envio' ? 'envio' : 'attachment';
    const docId = uuid();
    await run(`
      INSERT INTO crm_documents (id, deal_id, user_id, file_name, file_url, notes, doc_kind)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [docId, req.params.id, uid, fileName, fileUrl, notes?.trim() || null, kind]);

    res.status(201).json({ id: docId, fileName, fileUrl, notes: notes?.trim() || null, doc_kind: kind });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al agregar documento' });
  }
});

router.delete('/documents/:id', async (req, res) => {
  try {
    const uid = req.orgId;
    const result = await run('DELETE FROM crm_documents WHERE id = ? AND user_id = ?', [req.params.id, uid]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Documento no encontrado' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al eliminar documento' });
  }
});

router.get('/deals/:id/client-documents', async (req, res) => {
  try {
    const deal = await loadDealForRequest(req, req.params.id, { select: 'id' });
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    const rows = await query('SELECT * FROM deal_documents WHERE deal_id = ? ORDER BY created_at DESC', [req.params.id]);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al listar documentos del cliente' });
  }
});

router.post('/deals/:id/apply-ocr', async (req, res) => {
  try {
    const uid = req.orgId;
    const { documentId } = req.body;
    
    const deal = await loadDealForRequest(req, req.params.id, { select: 'id, internal_notes' });
    if (!deal) return res.status(404).json({ error: 'Deal no encontrado' });

    const doc = await get('SELECT * FROM deal_documents WHERE id = ? AND deal_id = ?', [documentId, req.params.id]);
    if (!doc || !doc.extracted_data) return res.status(400).json({ error: 'Documento sin datos OCR' });

    let extracted;
    try { extracted = typeof doc.extracted_data === 'string' ? JSON.parse(doc.extracted_data) : doc.extracted_data; } catch(e) { return res.status(400).json({error: 'Datos corruptos'}); }

    // Format the JSON data into a readable string to append to internal notes
    const dataStr = Object.entries(extracted).map(([k,v]) => `${k}: ${v}`).join('\n');
    const newNotes = (deal.internal_notes ? deal.internal_notes + '\n\n' : '') + `--- Datos extraídos de ${doc.document_type} ---\n${dataStr}`;

    await run('UPDATE crm_deals SET internal_notes = ?, updated_at = NOW() WHERE id = ?', [newNotes, req.params.id]);
    await run("UPDATE deal_documents SET status = 'approved' WHERE id = ?", [documentId]);

    res.json({ success: true, notes: newNotes });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al aplicar datos OCR' });
  }
});

// --- FASE 3.5: GESTIÓN DE EQUIPO ---
router.get('/team', async (req, res) => {
  try {
    // Solo el jefe puede ver esto
    if (req.user.parent_id) return res.status(403).json({ error: 'Solo el administrador puede ver el equipo' });
    const team = await query(
      'SELECT id, email, name, permissions, created_at FROM users WHERE parent_id = ? ORDER BY created_at DESC',
      [req.user.id]
    );
    team.forEach(t => {
      if (t.permissions && typeof t.permissions === 'string') {
        try { t.permissions = JSON.parse(t.permissions); } catch(e){}
      }
    });
    res.json(team);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener equipo' });
  }
});

router.post('/team', async (req, res) => {
  try {
    if (req.user.parent_id) return res.status(403).json({ error: 'Solo el administrador puede crear empleados' });
    const { email, password, name, permissions } = req.body;
    if (!email || !password || !name) return res.status(400).json({ error: 'Faltan campos' });

    const exists = await get('SELECT id FROM users WHERE email = ?', [email.toLowerCase()]);
    if (exists) return res.status(409).json({ error: 'El email ya está registrado' });

    const empId = uuid();
    const bcrypt = (await import('bcryptjs')).default;
    const hash = bcrypt.hashSync(password, 10);
    
    await run(
      'INSERT INTO users (id, email, password_hash, role, name, parent_id, permissions) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [empId, email.toLowerCase(), hash, req.user.role, name, req.user.id, JSON.stringify(permissions || [])]
    );
    res.status(201).json({ id: empId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al crear empleado' });
  }
});

router.put('/team/:id', async (req, res) => {
  try {
    if (req.user.parent_id) return res.status(403).json({ error: 'No autorizado' });
    const { name, permissions, password } = req.body;
    const sets = [];
    const params = [];
    if (name) { sets.push('name = ?'); params.push(name); }
    if (permissions) { sets.push('permissions = ?'); params.push(JSON.stringify(permissions)); }
    if (password) {
      const bcrypt = (await import('bcryptjs')).default;
      sets.push('password_hash = ?'); params.push(bcrypt.hashSync(password, 10));
    }
    if (sets.length === 0) return res.json({ success: true });
    
    params.push(req.params.id, req.user.id);
    await run(`UPDATE users SET ${sets.join(', ')} WHERE id = ? AND parent_id = ?`, params);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar empleado' });
  }
});

router.delete('/team/:id', async (req, res) => {
  try {
    if (req.user.parent_id) return res.status(403).json({ error: 'No autorizado' });
    await run('DELETE FROM users WHERE id = ? AND parent_id = ?', [req.params.id, req.user.id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al eliminar empleado' });
  }
});

// Ranking de desempeño por vendedor (incluye al dueño). Solo el administrador.
router.get('/team/performance', async (req, res) => {
  try {
    if (req.user.parent_id) return res.status(403).json({ error: 'Solo el administrador puede ver el desempeño' });
    const ownerId = req.user.id;
    const dealType = dealTypeForRole(req.user.role);
    const wonStage = req.user.role === 'gestor' ? 'completado' : 'vendido';

    const rows = await query(`
      SELECT u.id, u.name, u.email,
        SUM(CASE WHEN d.closed_by = u.id AND d.stage = ? THEN 1 ELSE 0 END) AS dealsClosed,
        COALESCE(SUM(CASE WHEN d.closed_by = u.id AND d.stage = ? THEN d.estimated_value ELSE 0 END), 0) AS revenueClosed,
        SUM(CASE WHEN d.assigned_to = u.id AND d.stage NOT IN (?, 'perdido') THEN 1 ELSE 0 END) AS assignedActive
      FROM users u
      LEFT JOIN crm_deals d
        ON (d.assigned_to = u.id OR d.closed_by = u.id)
       AND d.user_id = ? AND d.deal_type = ?
      WHERE u.id = ? OR u.parent_id = ?
      GROUP BY u.id, u.name, u.email
      ORDER BY dealsClosed DESC, revenueClosed DESC, u.name ASC
    `, [wonStage, wonStage, wonStage, ownerId, dealType, ownerId, ownerId]);

    res.json(rows.map(r => ({
      id: r.id,
      name: r.name,
      email: r.email,
      isOwner: r.id === ownerId,
      dealsClosed: Number(r.dealsClosed || 0),
      revenueClosed: Number(r.revenueClosed || 0),
      assignedActive: Number(r.assignedActive || 0),
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar desempeño del equipo' });
  }
});

// --- PERITOS (gestor titular) ---
function gestorOwnerOnly(req, res, next) {
  if (req.user.role !== 'gestor' || req.user.parent_id) {
    return res.status(403).json({ error: 'Solo el titular de la gestoría puede administrar peritos' });
  }
  next();
}

/** Crea (idempotente) el gasto de pago a perito en Finanzas. */
async function ensurePeritoServiceExpense(deal, userId) {
  const cost = deal.perito_service_cost != null ? Number(deal.perito_service_cost) : null;
  if (cost == null || !Number.isFinite(cost) || cost <= 0) return;
  const existing = await get(
    `SELECT id FROM fin_transactions
     WHERE deal_id = ? AND user_id = ? AND category = 'pago_perito' AND type = 'expense'
     LIMIT 1`,
    [deal.id, userId],
  );
  if (existing) return;
  let peritoName = 'perito';
  if (deal.perito_id) {
    const perito = await get('SELECT name FROM users WHERE id = ?', [deal.perito_id]);
    if (perito?.name) peritoName = perito.name;
  }
  const contact = deal.contact_id
    ? await get('SELECT name FROM contacts WHERE id = ?', [deal.contact_id])
    : null;
  const title = deal.title || 'Trámite';
  const clientPart = contact?.name ? ` · Cliente: ${contact.name}` : '';
  const description = `Pago servicio perito — ${peritoName} — ${title}${clientPart}`;
  await run(
    `INSERT INTO fin_transactions
       (id, user_id, deal_id, type, amount, description, category, date, payment_method, referencia)
     VALUES (?, ?, ?, 'expense', ?, ?, 'pago_perito', CURDATE(), 'general', ?)`,
    [uuid(), userId, deal.id, cost, description.slice(0, 255), `PERITO-${String(deal.id).slice(0, 8)}`],
  );
}

async function clearPeritoServiceExpense(dealId, userId) {
  await run(
    `DELETE FROM fin_transactions
     WHERE deal_id = ? AND user_id = ? AND category = 'pago_perito' AND type = 'expense'`,
    [dealId, userId],
  );
}

router.get('/peritos/list-assign', async (req, res) => {
  try {
    if (req.user.role !== 'gestor') return res.status(403).json({ error: 'No autorizado' });
    const rows = await query(
      "SELECT id, name FROM users WHERE role = 'perito' AND parent_id = ? ORDER BY name",
      [req.orgId],
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Error al listar peritos' });
  }
});

router.get('/peritos/performance', gestorOwnerOnly, async (req, res) => {
  try {
    const rows = await query(
      `SELECT u.id, u.name, u.email,
        COUNT(d.id) AS totalAssigned,
        SUM(CASE WHEN d.perito_stage = ? THEN 1 ELSE 0 END) AS completedSuccess,
        SUM(CASE WHEN d.perito_id IS NOT NULL AND COALESCE(d.perito_stage, 'tramite') != ? THEN 1 ELSE 0 END) AS inProgress
       FROM users u
       LEFT JOIN crm_deals d ON d.perito_id = u.id AND d.user_id = ?
       WHERE u.role = 'perito' AND u.parent_id = ?
       GROUP BY u.id, u.name, u.email
       ORDER BY completedSuccess DESC, u.name ASC`,
      [PERITO_SUCCESS_STAGE, PERITO_SUCCESS_STAGE, req.user.id, req.user.id],
    );
    res.json(rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      totalAssigned: Number(r.totalAssigned || 0),
      completedSuccess: Number(r.completedSuccess || 0),
      inProgress: Number(r.inProgress || 0),
    })));
  } catch (err) {
    res.status(500).json({ error: 'Error al cargar desempeño' });
  }
});

router.get('/peritos/overview', async (req, res) => {
  try {
    if (req.user.role !== 'gestor') return res.status(403).json({ error: 'No autorizado' });
    const status = req.query.status === 'pagado' ? 'pagado' : 'pendiente';
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(50, Math.max(5, parseInt(String(req.query.limit || '15'), 10) || 15));
    const offset = (page - 1) * limit;

    const countRows = await query(
      `SELECT
         SUM(CASE WHEN COALESCE(d.perito_service_paid, 'pendiente') = 'pendiente' THEN 1 ELSE 0 END) AS pendiente,
         SUM(CASE WHEN d.perito_service_paid = 'pagado' THEN 1 ELSE 0 END) AS pagado
       FROM crm_deals d
       WHERE d.user_id = ? AND d.deal_type = 'tramite' AND d.perito_id IS NOT NULL`,
      [req.orgId],
    );
    const totals = {
      pendiente: Number(countRows[0]?.pendiente || 0),
      pagado: Number(countRows[0]?.pagado || 0),
    };
    const total = status === 'pagado' ? totals.pagado : totals.pendiente;

    // LIMIT/OFFSET van interpolados: mysql2 falla con placeholders (ER_WRONG_ARGUMENTS).
    const rows = await query(
      `SELECT d.id, d.title, d.estimated_value, d.perito_stage, d.perito_poliza_status,
              d.perito_service_cost, d.perito_service_paid,
              d.perito_service_receipt_url, d.perito_service_receipt_name,
              d.perito_assigned_at, d.perito_completed_at, p.name AS perito_name, p.id AS perito_id
       FROM crm_deals d
       LEFT JOIN users p ON p.id = d.perito_id
       WHERE d.user_id = ? AND d.deal_type = 'tramite' AND d.perito_id IS NOT NULL
         AND COALESCE(d.perito_service_paid, 'pendiente') = ?
       ORDER BY d.updated_at DESC
       LIMIT ${limit} OFFSET ${offset}`,
      [req.orgId, status],
    );

    res.json({
      items: rows.map((r) => ({
        id: r.id,
        title: r.title,
        estimatedValue: Number(r.estimated_value || 0),
        peritoId: r.perito_id,
        peritoName: r.perito_name,
        peritoStage: r.perito_stage || 'tramite',
        peritoStageLabel: PERITO_STAGE_LABELS[r.perito_stage] || PERITO_STAGE_LABELS.tramite,
        peritoPolizaStatus: r.perito_poliza_status || 'pendiente',
        peritoServiceCost: r.perito_service_cost != null ? Number(r.perito_service_cost) : null,
        peritoServicePaid: r.perito_service_paid === 'pagado' ? 'pagado' : 'pendiente',
        peritoServiceReceiptUrl: r.perito_service_receipt_url || null,
        peritoServiceReceiptName: r.perito_service_receipt_name || null,
        peritoAssignedAt: r.perito_assigned_at,
        peritoCompletedAt: r.perito_completed_at,
      })),
      totals,
      page,
      limit,
      total,
      pages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cargar seguimiento de peritos' });
  }
});

router.post('/peritos/deals/:id/mark-service-paid', gestorOwnerOnly, async (req, res) => {
  try {
    const deal = await get(
      `SELECT id, title, contact_id, perito_id, perito_service_cost, perito_service_paid,
              perito_service_receipt_url, perito_service_receipt_name
       FROM crm_deals
       WHERE id = ? AND user_id = ? AND deal_type = 'tramite' AND perito_id IS NOT NULL`,
      [req.params.id, req.user.id],
    );
    if (!deal) return res.status(404).json({ error: 'Trámite no encontrado' });

    const receiptUrl = typeof req.body?.receiptUrl === 'string' ? req.body.receiptUrl.trim() : '';
    const receiptName = typeof req.body?.receiptName === 'string' ? req.body.receiptName.trim() : '';

    await run(
      `UPDATE crm_deals
       SET perito_service_paid = 'pagado',
           perito_service_paid_at = COALESCE(perito_service_paid_at, NOW()),
           perito_service_receipt_url = COALESCE(?, perito_service_receipt_url),
           perito_service_receipt_name = COALESCE(?, perito_service_receipt_name),
           updated_at = NOW()
       WHERE id = ? AND user_id = ?`,
      [
        receiptUrl || null,
        receiptUrl ? (receiptName || 'Comprobante de pago') : null,
        deal.id,
        req.user.id,
      ],
    );

    await ensurePeritoServiceExpense(deal, req.user.id);

    const updated = await get(
      `SELECT d.id, d.title, d.estimated_value, d.perito_stage, d.perito_poliza_status,
              d.perito_service_cost, d.perito_service_paid,
              d.perito_service_receipt_url, d.perito_service_receipt_name,
              d.perito_assigned_at, d.perito_completed_at, p.name AS perito_name, p.id AS perito_id
       FROM crm_deals d
       LEFT JOIN users p ON p.id = d.perito_id
       WHERE d.id = ?`,
      [deal.id],
    );

    res.json({
      ok: true,
      item: {
        id: updated.id,
        title: updated.title,
        estimatedValue: Number(updated.estimated_value || 0),
        peritoId: updated.perito_id,
        peritoName: updated.perito_name,
        peritoStage: updated.perito_stage || 'tramite',
        peritoStageLabel: PERITO_STAGE_LABELS[updated.perito_stage] || PERITO_STAGE_LABELS.tramite,
        peritoPolizaStatus: updated.perito_poliza_status || 'pendiente',
        peritoServiceCost: updated.perito_service_cost != null ? Number(updated.perito_service_cost) : null,
        peritoServicePaid: 'pagado',
        peritoServiceReceiptUrl: updated.perito_service_receipt_url || null,
        peritoServiceReceiptName: updated.perito_service_receipt_name || null,
        peritoAssignedAt: updated.perito_assigned_at,
        peritoCompletedAt: updated.perito_completed_at,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo marcar como pagado' });
  }
});

router.get('/peritos', gestorOwnerOnly, async (req, res) => {
  try {
    const rows = await query(
      `SELECT id, email, phone, name, last_seen_at, created_at AS createdAt FROM users
       WHERE role = 'perito' AND parent_id = ? ORDER BY name ASC`,
      [req.user.id],
    );
    res.json(rows.map(r => ({
      id: r.id,
      email: r.email?.endsWith('@peritos.tramitesmx.local') ? null : r.email,
      phone: r.phone || null,
      name: r.name,
      createdAt: r.createdAt,
      lastSeenAt: r.last_seen_at || null,
      hasLoggedIn: !!r.last_seen_at,
      online: isUserOnline(r.id),
    })));
  } catch (err) {
    res.status(500).json({ error: 'Error al listar peritos' });
  }
});

router.post('/peritos/:id/impersonate', gestorOwnerOnly, async (req, res) => {
  try {
    const perito = await get(
      "SELECT * FROM users WHERE id = ? AND role = 'perito' AND parent_id = ?",
      [req.params.id, req.user.id],
    );
    if (!perito) return res.status(404).json({ error: 'Perito no encontrado' });
    if (perito.status === 'deactivated') {
      return res.status(400).json({ error: 'La cuenta del perito está desactivada' });
    }

    const { password_hash, ...safe } = perito;
    if (safe.permissions && typeof safe.permissions === 'string') {
      try { safe.permissions = JSON.parse(safe.permissions); } catch { /* ignore */ }
    }
    safe.needsLegalAcceptance = false;
    safe.impersonatedBy = req.user.id;
    safe.impersonatorName = req.user.name || '';

    const token = signToken(safe, {
      impersonatedBy: req.user.id,
      impersonatorName: safe.impersonatorName,
    });

    res.json({ token, user: safe });
  } catch (err) {
    console.error('perito impersonate:', err);
    res.status(500).json({ error: 'No se pudo abrir el panel del perito' });
  }
});

router.post('/peritos', gestorOwnerOnly, async (req, res) => {
  try {
    const { phone, password, name } = req.body;
    const cleanPhone = normalizeMxPhone(phone);
    if (!name?.trim() || !password) {
      return res.status(400).json({ error: 'Nombre, teléfono y contraseña requeridos' });
    }
    if (!cleanPhone) {
      return res.status(400).json({ error: 'El teléfono debe tener 10 dígitos' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres' });
    }
    const taken = await get("SELECT id FROM users WHERE role = 'perito' AND phone = ?", [cleanPhone]);
    if (taken) return res.status(409).json({ error: 'Ese teléfono ya pertenece a otro perito' });
    const id = uuid();
    const bcrypt = (await import('bcryptjs')).default;
    await run(
      `INSERT INTO users (id, email, phone, password_hash, role, name, parent_id, status) VALUES (?, ?, ?, ?, 'perito', ?, ?, 'active')`,
      [id, peritoInternalEmail(cleanPhone), cleanPhone, bcrypt.hashSync(password, 10), name.trim(), req.user.id],
    );
    res.status(201).json({
      id,
      name: name.trim(),
      phone: cleanPhone,
      loginPath: '/login/gestor',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al crear perito' });
  }
});

router.put('/peritos/:id', gestorOwnerOnly, async (req, res) => {
  try {
    const { name, password, phone } = req.body;
    const sets = [];
    const params = [];
    if (name?.trim()) { sets.push('name = ?'); params.push(name.trim()); }
    if (phone !== undefined) {
      const cleanPhone = normalizeMxPhone(phone);
      if (!cleanPhone) return res.status(400).json({ error: 'El teléfono debe tener 10 dígitos' });
      const taken = await get(
        "SELECT id FROM users WHERE role = 'perito' AND phone = ? AND id != ?",
        [cleanPhone, req.params.id],
      );
      if (taken) return res.status(409).json({ error: 'Ese teléfono ya pertenece a otro perito' });
      sets.push('phone = ?');
      params.push(cleanPhone);
    }
    if (password) {
      if (String(password).length < 6) {
        return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres' });
      }
      const bcrypt = (await import('bcryptjs')).default;
      sets.push('password_hash = ?');
      params.push(bcrypt.hashSync(password, 10));
    }
    if (!sets.length) return res.json({ ok: true });
    params.push(req.params.id, req.user.id);
    await run(`UPDATE users SET ${sets.join(', ')} WHERE id = ? AND parent_id = ? AND role = 'perito'`, params);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al actualizar perito' });
  }
});

router.delete('/peritos/:id', gestorOwnerOnly, async (req, res) => {
  try {
    await run(
      `UPDATE crm_deals SET perito_id = NULL, perito_stage = NULL, perito_assigned_at = NULL, perito_completed_at = NULL
       WHERE perito_id = ? AND user_id = ?`,
      [req.params.id, req.user.id],
    );
    await run(
      `UPDATE contacts SET perito_id = NULL, perito_assigned_at = NULL
       WHERE perito_id = ? AND user_id = ?`,
      [req.params.id, req.user.id],
    );
    await run('DELETE FROM users WHERE id = ? AND parent_id = ? AND role = ?', [req.params.id, req.user.id, 'perito']);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al eliminar perito' });
  }
});

// ==========================================
// Stripe Payments Integration
// ==========================================

router.get('/payment-providers', async (req, res) => {
  try {
    const owner = await get(
      'SELECT stripe_secret_key, mp_access_token, mp_public_key FROM users WHERE id = ?',
      [req.orgId],
    );
    res.json({
      stripe: !!(owner?.stripe_secret_key),
      mercadopago: !!(owner?.mp_access_token && owner?.mp_public_key),
    });
  } catch (err) {
    console.error('payment-providers error:', err);
    res.status(500).json({ error: 'Error al consultar métodos de pago' });
  }
});

router.post('/deals/:id/checkout', async (req, res) => {
  try {
    const dealId = req.params.id;
    const deal = await loadDealForRequest(req, dealId);
    if (!deal) return res.status(404).json({ error: 'Trámite no encontrado' });

    if (!deal.estimated_value || deal.estimated_value <= 0) {
      return res.status(400).json({ error: 'El trámite no tiene un valor válido para cobrar' });
    }

    // Get the Stripe keys for the organization owner
    const owner = await get('SELECT stripe_secret_key FROM users WHERE id = ?', [req.orgId]);
    if (!owner || !owner.stripe_secret_key) {
      return res.status(400).json({ error: 'Debes configurar tu Stripe Secret Key en la pestaña Perfil' });
    }

    const stripe = new Stripe(owner.stripe_secret_key);

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [
        {
          price_data: {
            currency: 'mxn',
            product_data: {
              name: deal.title || 'Cobro de Trámite/Apartado',
            },
            unit_amount: Math.round(deal.estimated_value * 100), // Stripe uses cents
          },
          quantity: 1,
        },
      ],
      mode: 'payment',
      success_url: `http://localhost:4200/pay/success?session_id={CHECKOUT_SESSION_ID}&deal_id=${dealId}`,
      cancel_url: `http://localhost:4200/panel`,
      metadata: { deal_id: dealId },
    });

    await run('UPDATE crm_deals SET payment_session_id = ? WHERE id = ?', [session.id, dealId]);

    res.json({ url: session.url });
  } catch (err) {
    console.error('Stripe Checkout Error:', err);
    res.status(500).json({ error: 'Error al generar link de pago: ' + err.message });
  }
});

router.post('/deals/:id/register-payment', async (req, res) => {
  try {
    const dealId = req.params.id;
    const { amount, paymentMethod, notes, paidAt } = req.body;
    const orgUser = await get('SELECT fin_payment_methods FROM users WHERE id = ?', [req.orgId]);
    const allowed = enabledManualPaymentMethodIds(orgUser?.fin_payment_methods);
    const isCourtesy = String(paymentMethod || '').toLowerCase() === 'cortesia';
    // Cortesía siempre disponible; no requiere estar en Finanzas
    if (!paymentMethod || (!isCourtesy && !allowed.includes(paymentMethod))) {
      return res.status(400).json({ error: 'Método de pago inválido o no configurado en Finanzas' });
    }

    const deal = await loadDealForRequest(req, dealId);
    if (!deal) return res.status(404).json({ error: 'Trámite no encontrado' });
    if (deal.payment_status === 'paid') {
      return res.status(400).json({ error: 'Este trámite ya está marcado como pagado. Usa «Cobrar ajuste» si el nuevo trámite cuesta más.' });
    }

    const paidAmount = isCourtesy ? 0 : Number(amount ?? deal.estimated_value ?? 0);
    if (!isCourtesy && (!paidAmount || paidAmount <= 0)) {
      return res.status(400).json({ error: 'Indica un monto válido para registrar el pago' });
    }

    await finalizeDealPayment(dealId, {
      amount: paidAmount,
      paymentMethod,
      keepStage: true,
      notes: notes?.trim() || null,
      paidAt: paidAt || null,
    });

    const paidOn = paidAt ? String(paidAt).slice(0, 10) : '';
    const dateNote = /^\d{4}-\d{2}-\d{2}$/.test(paidOn) ? ` con fecha ${paidOn.slice(8, 10)}/${paidOn.slice(5, 7)}/${paidOn.slice(0, 4)}` : '';
    const activityMsg = isCourtesy
      ? `Marcado como cortesía (sin cobro ni ingreso en Finanzas)${notes?.trim() ? `: ${notes.trim()}` : ''}`
      : `Pago registrado manualmente (${paymentMethod}) por $${paidAmount} MXN${dateNote}`;
    await run(
      `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content) VALUES (?, ?, ?, 'note', ?)`,
      [uuid(), dealId, req.orgId, activityMsg],
    );

    const updated = await get(`
      SELECT d.*, DATEDIFF(NOW(), d.stage_changed_at) as days_in_stage
      FROM crm_deals d WHERE d.id = ? AND d.user_id = ?
    `, [dealId, req.orgId]);

    res.json(dealRow(updated));
  } catch (err) {
    console.error('register-payment error:', err);
    res.status(500).json({ error: err.message || 'Error al registrar el pago' });
  }
});

/** Sustituye el servicio/título del trámite sin crear cobro nuevo. */
router.post('/deals/:id/change-service', async (req, res) => {
  try {
    if (req.user.role !== 'gestor') {
      return res.status(403).json({ error: 'Solo gestores pueden cambiar el trámite' });
    }
    const dealId = req.params.id;
    const serviceName = String(req.body?.serviceName || '').trim();
    const updatePrice = req.body?.updatePrice !== false;
    if (!serviceName) return res.status(400).json({ error: 'Indica el nuevo servicio' });

    const deal = await loadDealForRequest(req, dealId);
    if (!deal) return res.status(404).json({ error: 'Trámite no encontrado' });
    if (deal.deal_type !== 'tramite') {
      return res.status(400).json({ error: 'Solo aplica a trámites' });
    }

    const gestor = await get('SELECT id FROM gestores WHERE user_id = ?', [req.orgId]);
    if (!gestor) return res.status(404).json({ error: 'Perfil de gestor no encontrado' });

    const service = await get(
      'SELECT id, name, price FROM gestor_services WHERE gestor_id = ? AND name = ? LIMIT 1',
      [gestor.id, serviceName],
    );
    if (!service) return res.status(400).json({ error: 'Servicio no encontrado en tu catálogo' });

    const newPrice = Number(service.price) || 0;
    const invoice = await get(
      'SELECT amount FROM deal_invoices WHERE deal_id = ? ORDER BY created_at DESC LIMIT 1',
      [dealId],
    );
    const paidFin = await get(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM fin_transactions
       WHERE deal_id = ? AND type = 'income' AND category IN ('pago_tramite', 'ajuste_tramite')`,
      [dealId],
    );
    // Solo dinero real (factura / finanzas). Cortesía queda en 0.
    const paidAmount = Math.max(Number(invoice?.amount) || 0, Number(paidFin?.total) || 0);

    const oldTitle = deal.title || '';
    const sets = ['title = ?', 'gestor_service_id = ?', 'updated_at = NOW()'];
    const params = [service.name, service.id];
    if (updatePrice && newPrice > 0) {
      sets.push('estimated_value = ?');
      params.push(newPrice);
    }
    params.push(dealId, req.orgId);
    await run(
      `UPDATE crm_deals SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
      params,
    );

    if (deal.ref_type === 'solicitud' && deal.ref_id) {
      try {
        await run(
          'UPDATE solicitudes SET service_name = ? WHERE id = ? AND gestor_id = ?',
          [service.name, deal.ref_id, gestor.id],
        );
      } catch { /* optional */ }
    }

    const nextEstimated = (updatePrice && newPrice > 0) ? newPrice : Number(deal.estimated_value) || 0;
    const adjustmentDue = deal.payment_status === 'paid' && nextEstimated > paidAmount
      ? Math.round((nextEstimated - paidAmount) * 100) / 100
      : 0;

    await run(
      `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content) VALUES (?, ?, ?, 'note', ?)`,
      [
        uuid(),
        dealId,
        req.orgId,
        `Trámite sustituido: «${oldTitle || 'Sin título'}» → «${service.name}»`
          + (updatePrice && newPrice > 0 ? ` (valor $${newPrice} MXN)` : '')
          + (adjustmentDue > 0 ? `. Ajuste pendiente: $${adjustmentDue} MXN` : '')
          + (deal.payment_status === 'paid' && adjustmentDue <= 0 ? '. El pago previo se conserva.' : ''),
      ],
    );

    const updated = await get(`
      SELECT d.*, DATEDIFF(NOW(), d.stage_changed_at) as days_in_stage
      FROM crm_deals d WHERE d.id = ? AND d.user_id = ?
    `, [dealId, req.orgId]);

    res.json({
      deal: dealRow(updated),
      previousTitle: oldTitle,
      newTitle: service.name,
      newPrice,
      paidAmount,
      adjustmentDue,
      paymentStatus: updated.payment_status,
    });
  } catch (err) {
    console.error('change-service error:', err);
    res.status(500).json({ error: err.message || 'Error al cambiar el trámite' });
  }
});

/** Cobro del ajuste cuando el trámite ya estaba pagado y el nuevo servicio cuesta más. */
router.post('/deals/:id/register-adjustment', async (req, res) => {
  try {
    const dealId = req.params.id;
    const { amount, paymentMethod, notes, paidAt } = req.body;
    const orgUser = await get('SELECT fin_payment_methods FROM users WHERE id = ?', [req.orgId]);
    const allowed = enabledManualPaymentMethodIds(orgUser?.fin_payment_methods);
    if (!paymentMethod || !allowed.includes(paymentMethod) || String(paymentMethod).toLowerCase() === 'cortesia') {
      return res.status(400).json({ error: 'Método de pago inválido para el ajuste' });
    }

    const deal = await loadDealForRequest(req, dealId);
    if (!deal) return res.status(404).json({ error: 'Trámite no encontrado' });
    if (deal.payment_status !== 'paid') {
      return res.status(400).json({ error: 'El ajuste solo aplica si el trámite ya está pagado' });
    }

    const adjAmount = Number(amount);
    if (!adjAmount || adjAmount <= 0) {
      return res.status(400).json({ error: 'Indica el monto del ajuste' });
    }

    const paymentDate = paidAt == null || String(paidAt).trim() === ''
      ? null
      : resolvePaymentDate(paidAt);
    const methodLabel = resolvePaymentMethodLabel(paymentMethod, orgUser?.fin_payment_methods);
    const description = notes?.trim()
      ? `Ajuste — ${methodLabel} — ${deal.title || 'Trámite'} (${notes.trim()})`
      : `Ajuste — ${methodLabel} — ${deal.title || 'Trámite'}`;

    await run(
      `INSERT INTO fin_transactions (id, user_id, deal_id, type, amount, description, date, category, payment_method, referencia)
       VALUES (?, ?, ?, 'income', ?, ?, ${paymentDate ? '?' : 'CURDATE()'}, 'ajuste_tramite', ?, ?)`,
      [
        uuid(),
        req.orgId,
        dealId,
        adjAmount,
        description,
        ...(paymentDate ? [paymentDate] : []),
        paymentMethod,
        `AJUSTE-${Date.now().toString().slice(-6)}`,
      ],
    );

    await run(
      `INSERT INTO crm_activities (id, deal_id, user_id, activity_type, content) VALUES (?, ?, ?, 'note', ?)`,
      [uuid(), dealId, req.orgId, `Ajuste de precio registrado (${paymentMethod}) por $${adjAmount} MXN`],
    );

    const updated = await get(`
      SELECT d.*, DATEDIFF(NOW(), d.stage_changed_at) as days_in_stage
      FROM crm_deals d WHERE d.id = ? AND d.user_id = ?
    `, [dealId, req.orgId]);

    res.json(dealRow(updated));
  } catch (err) {
    console.error('register-adjustment error:', err);
    res.status(500).json({ error: err.message || 'Error al registrar el ajuste' });
  }
});

// ─── AI INSIGHTS (legacy stats — use GET /ai/insights above for AI tips) ───
router.get('/ai/insights/stats', async (req, res) => {
  try {
    const uid = req.orgId;
    const [totalDeals, openDeals, closedDeals, totalContacts] = await Promise.all([
      get('SELECT COUNT(*) as n FROM crm_deals WHERE user_id = ?', [uid]),
      get("SELECT COUNT(*) as n FROM crm_deals WHERE user_id = ? AND stage NOT IN ('completado','perdido')", [uid]),
      get("SELECT COUNT(*) as n FROM crm_deals WHERE user_id = ? AND stage = 'completado'", [uid]),
      get('SELECT COUNT(*) as n FROM contacts WHERE user_id = ?', [uid]),
    ]);
    const convRate = totalDeals.n > 0 ? Math.round((closedDeals.n / totalDeals.n) * 100) : 0;
    res.json({
      summary: `Tienes ${openDeals.n} trámites activos de ${totalDeals.n} totales con una tasa de cierre del ${convRate}%.`,
      insights: [
        { icon: '📋', text: `${totalDeals.n} trámites totales registrados` },
        { icon: '⏳', text: `${openDeals.n} trámites activos en proceso` },
        { icon: '✅', text: `${closedDeals.n} trámites completados (${convRate}% de cierre)` },
        { icon: '👥', text: `${totalContacts.n} contactos en tu CRM` },
      ]
    });
  } catch (err) {
    console.error('AI Insights error:', err);
    res.status(500).json({ error: 'Error al obtener insights' });
  }
});

router.post('/deals/:id/client-access', async (req, res) => {
  try {
    if (req.user.role !== 'gestor') return res.status(403).json({ error: 'No autorizado' });
    const deal = await get(`
      SELECT d.id, d.title, c.name as contact_name, c.email as contact_email, c.phone as contact_phone, c.whatsapp as contact_whatsapp
      FROM crm_deals d
      JOIN contacts c ON c.id = d.contact_id
      WHERE d.id = ? AND d.user_id = ?
    `, [req.params.id, req.orgId]);
    if (!deal) return res.status(404).json({ error: 'Trámite no encontrado' });

    const phoneRaw = deal.contact_phone || deal.contact_whatsapp || '';
    if (phoneRaw && !normalizeMxPhone(phoneRaw) && !deal.contact_email) {
      return res.status(400).json({ error: 'Teléfono inválido. Usa 10 dígitos de México o número internacional con lada' });
    }
    const gestor = await get('SELECT name FROM gestores WHERE user_id = ?', [req.orgId]);
    const access = await ensureClientUser({
      clientName: deal.contact_name,
      clientEmail: deal.contact_email,
      clientPhone: phoneRaw,
      gestorUserId: req.orgId,
      gestorName: gestor?.name,
      serviceName: deal.title,
      resetPassword: !!req.body?.reset,
    });
    if (!access) {
      return res.status(400).json({ error: 'Agrega un teléfono válido (México o internacional con lada) o un correo para crear el usuario' });
    }
    res.json(access);
  } catch (err) {
    console.error('client-access:', err);
    res.status(500).json({ error: err.message || 'No se pudo crear el acceso del cliente' });
  }
});

// ─── CHAT MESSAGES (Gestor ↔ Cliente) ─────────────────────
router.get('/deals/:id/messages', async (req, res) => {
  try {
    const deal = await loadDealForRequest(req, req.params.id, { select: 'id' });
    if (!deal) return res.status(404).json({ error: 'Trámite no encontrado' });
    const messages = await query(`
      SELECT m.id, m.sender_id, m.message, m.file_url, m.created_at, m.channel,
             u.name as sender_name, u.role as sender_role
      FROM chat_messages m
      JOIN users u ON u.id = m.sender_id
      WHERE m.deal_id = ? AND COALESCE(m.channel, 'client') = 'client'
      ORDER BY m.created_at ASC
    `, [req.params.id]);
    res.json(messages);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener mensajes' });
  }
});

router.post('/deals/:id/messages', async (req, res) => {
  try {
    const { message, fileUrl } = req.body;
    if (!message && !fileUrl) return res.status(400).json({ error: 'Mensaje vacío' });
    const deal = await loadDealForRequest(req, req.params.id);
    if (!deal) return res.status(404).json({ error: 'Trámite no encontrado' });
    const id = uuid();
    await run(
      `INSERT INTO chat_messages (id, deal_id, sender_id, message, file_url, channel)
       VALUES (?, ?, ?, ?, ?, 'client')`,
      [id, req.params.id, req.user.id, message || null, fileUrl || null],
    );
    const saved = await get(`
      SELECT m.id, m.sender_id, m.message, m.file_url, m.created_at, m.channel,
             u.name as sender_name, u.role as sender_role
      FROM chat_messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `, [id]);

    const notified = await notifyDealClient(req.params.id, {
      title: 'Nuevo mensaje de tu gestor',
      body: message ? message.substring(0, 140) : 'Te enviaron un archivo.',
    });
    emitChatMessage(req.params.id, { ...saved, channel: 'client' });

    res.status(201).json({ ...saved, notified });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al enviar mensaje' });
  }
});

// ─── CHAT STAFF (Gestor ↔ Perito) ─────────────────────────
router.get('/deals/:id/staff-messages', async (req, res) => {
  try {
    const deal = await loadDealForRequest(req, req.params.id, { select: 'id, perito_id' });
    if (!deal) return res.status(404).json({ error: 'Trámite no encontrado' });
    const messages = await query(`
      SELECT m.id, m.sender_id, m.message, m.file_url, m.created_at, m.channel,
             u.name as sender_name, u.role as sender_role
      FROM chat_messages m
      JOIN users u ON u.id = m.sender_id
      WHERE m.deal_id = ? AND m.channel = 'staff'
      ORDER BY m.created_at ASC
    `, [req.params.id]);
    res.json(messages);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener mensajes del perito' });
  }
});

router.post('/deals/:id/staff-messages', async (req, res) => {
  try {
    const { message, fileUrl } = req.body;
    if (!message && !fileUrl) return res.status(400).json({ error: 'Mensaje vacío' });
    const deal = await loadDealForRequest(req, req.params.id);
    if (!deal) return res.status(404).json({ error: 'Trámite no encontrado' });
    if (!deal.perito_id) {
      return res.status(400).json({ error: 'Asigna un perito para usar este chat' });
    }

    const id = uuid();
    await run(
      `INSERT INTO chat_messages (id, deal_id, sender_id, message, file_url, channel)
       VALUES (?, ?, ?, ?, ?, 'staff')`,
      [id, req.params.id, req.user.id, message || null, fileUrl || null],
    );
    const saved = await get(`
      SELECT m.id, m.sender_id, m.message, m.file_url, m.created_at, m.channel,
             u.name as sender_name, u.role as sender_role
      FROM chat_messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `, [id]);

    const notifId = uuid();
    const title = 'Mensaje de la gestoría';
    const body = message ? message.substring(0, 100) : 'Te enviaron un archivo.';
    await run(
      `INSERT INTO notifications (id, user_id, type, title, body, ref_id) VALUES (?, ?, 'perito_update', ?, ?, ?)`,
      [notifId, deal.perito_id, title, body, deal.id],
    );
    emitUserNotification(deal.perito_id, {
      id: notifId,
      type: 'perito_update',
      title,
      body,
      ref_id: deal.id,
      is_read: 0,
      created_at: new Date().toISOString(),
    });
    emitChatMessage(req.params.id, { ...saved, channel: 'staff' });

    res.status(201).json(saved);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al enviar mensaje al perito' });
  }
});

// --- AUTOMATIONS ---
router.get('/automations', async (req, res) => {
  try {
    const uid = req.orgId;
    const rows = await query('SELECT * FROM crm_automations WHERE user_id = ? ORDER BY created_at DESC', [uid]);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Error al listar automatizaciones' });
  }
});

router.post('/automations', async (req, res) => {
  try {
    const uid = req.orgId;
    const { name, trigger_event, trigger_stage, trigger_delay_days, action_type, action_content, is_active } = req.body;
    const id = uuid();
    await run(`INSERT INTO crm_automations (id, user_id, name, trigger_event, trigger_stage, trigger_delay_days, action_type, action_content, is_active) 
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, uid, name, trigger_event, trigger_stage, trigger_delay_days || 0, action_type, action_content, is_active === undefined ? true : is_active]);
    res.status(201).json({ id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al crear automatización' });
  }
});

router.delete('/automations/:id', async (req, res) => {
  try {
    const uid = req.orgId;
    await run('DELETE FROM crm_automations WHERE id = ? AND user_id = ?', [req.params.id, uid]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al eliminar automatización' });
  }
});

export default router;
