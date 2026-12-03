import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import { get, query, run } from '../db.js';
import { authRequired, signToken } from '../middleware/auth.js';
import { sanitizeRestrictionDay } from '../crm/circulation-rule.js';
import Stripe from 'stripe';
import { sendEmail } from '../utils/mailer.js';
import { getFrontendBase } from '../utils/frontend-url.js';
import {
  getPlatformStripeAdmin,
  getOrgSubscriptionStatus,
  sendActivationEmailByEmail,
  activateUserSubscription,
  createActivationCheckout,
  buildSubscriptionCheckoutParams,
  isSubscriptionSessionComplete,
  resolveSubscriptionPriceId,
  STRIPE_TRIAL_DAYS,
} from '../utils/subscription-lifecycle.js';
import { staffHasPerm } from '../utils/org-access.js';
import { normalizeAiTraining, parseAiTraining } from '../utils/ai-training.js';
import { normalizeMxPhone, isInternalClientEmail } from '../utils/phone.js';
import { crmStagesArrayForRole, mergeCrmStagesForSave } from '../crm/stages.js';
import { slugify, uniqueUserSlug, uniqueGestorSlug } from '../utils/slug.js';

function getRegisterOrigin() {
  return getFrontendBase();
}

async function sendForgotPasswordEmail(toEmail, name, newPassword) {
  const subject = `Tu nueva contraseña de Trámites Vehiculares`;
  const html = `
      <h2 style="color: #ffffff; font-size: 20px; font-weight: 500;">Hola, ${name}</h2>
      <p style="color: #a0aec0; font-size: 15px; line-height: 1.6;">Hemos recibido una solicitud para restablecer tu contraseña. A continuación, te proporcionamos una contraseña provisional generada automáticamente de forma segura.</p>
      
      <div style="background-color: #0f1117; border: 1px dashed #c8a94a; border-radius: 8px; padding: 20px; text-align: center; margin: 30px 0;">
        <p style="color: #a0aec0; font-size: 13px; margin: 0 0 10px 0; text-transform: uppercase; letter-spacing: 1px;">Tu contraseña provisional es:</p>
        <span style="font-size: 28px; font-weight: bold; color: #c8a94a; letter-spacing: 4px;">${newPassword}</span>
      </div>

      <p style="color: #a0aec0; font-size: 15px; line-height: 1.6;">Te recomendamos iniciar sesión lo antes posible. Una vez dentro de tu panel, puedes cambiar esta contraseña desde la sección de <strong>Ajustes</strong>.</p>

      <div style="text-align: center; margin: 40px 0;">
        <a href="http://localhost:4200/login" style="background: linear-gradient(135deg, #c8a94a, #d4af37); color: #000; padding: 14px 32px; border-radius: 8px; text-decoration: none; font-weight: bold; font-size: 15px; display: inline-block;">Iniciar Sesión Ahora</a>
      </div>
  `;
  await sendEmail(toEmail, subject, `Tu contraseña provisional es: ${newPassword}`, html);
}

const router = Router();

router.post('/register', async (req, res) => {
  try {
    const {
      email,
      password,
      role,
      name,
      firstName,
      lastName,
      companyName,
      phone,
      acceptTerms,
      acceptPrivacy,
    } = req.body;

    if (!email || !password || !role) {
      return res.status(400).json({ error: 'Faltan campos obligatorios' });
    }
    if (!acceptTerms || !acceptPrivacy) {
      return res.status(400).json({
        error: 'Debes aceptar los Términos y condiciones y el Aviso de privacidad para registrarte',
      });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres' });
    }
    if (!['gestor', 'concesionaria', 'cliente'].includes(role)) {
      return res.status(400).json({ error: 'Rol inválido' });
    }

    let displayName = String(name || '').trim();
    let company = String(companyName || name || '').trim();
    let contactFirst = String(firstName || '').trim();
    let contactLast = String(lastName || '').trim();
    let phoneValue = String(phone || '').trim();

    if (role === 'gestor') {
      company = String(companyName || name || '').trim();
      if (!contactFirst || contactFirst.length < 2) {
        return res.status(400).json({ error: 'El nombre es obligatorio' });
      }
      if (!contactLast || contactLast.length < 2) {
        return res.status(400).json({ error: 'El apellido es obligatorio' });
      }
      if (!company || company.length < 2) {
        return res.status(400).json({ error: 'El nombre de la empresa es obligatorio' });
      }
      if (!phoneValue || phoneValue.length < 8) {
        return res.status(400).json({ error: 'El teléfono es obligatorio' });
      }
      displayName = `${contactFirst} ${contactLast}`.trim();
    } else {
      if (!displayName || displayName.length < 2) {
        return res.status(400).json({ error: 'El nombre comercial es obligatorio' });
      }
      company = displayName;
    }

    const exists = await get('SELECT id FROM users WHERE email = ?', [email.toLowerCase()]);
    if (exists) return res.status(409).json({ error: 'El email ya está registrado' });

    const userId = uuid();
    let stripeCheckoutUrl = null;
    let stripeSessionId = null;
    let initialStatus = 'active';

    const admin = (role === 'gestor' || role === 'concesionaria')
      ? await getPlatformStripeAdmin()
      : null;
    const priceId = resolveSubscriptionPriceId(admin, role);
    const needsPayment = !!(admin && priceId);
    if (needsPayment) initialStatus = 'pending_payment';

    const hash = bcrypt.hashSync(password, 10);
    // Registro público = origen "self" (campañas / login con Regístrate)
    await run(
      `INSERT INTO users (
         id, email, password_hash, role, name, status, phone, registration_source,
         terms_accepted_at, privacy_accepted_at, last_seen_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'self', NOW(), NOW(), NOW())`,
      [userId, email.toLowerCase(), hash, role, displayName, initialStatus, phoneValue || null],
    );

    if (role === 'concesionaria') {
      const baseSlug = slugify(company) || 'concesionaria';
      const slug = await uniqueUserSlug(get, baseSlug);
      await run('UPDATE users SET slug = ? WHERE id = ?', [slug, userId]);
    }

    if (role === 'gestor') {
      const slugBase = slugify(company) || 'gestor';
      const slug = await uniqueGestorSlug(get, slugBase);
      const contactLine = `Contacto: ${displayName}`;
      await run(`
        INSERT INTO gestores (id, user_id, slug, name, location, state, banner_url, photo_url, bio, phone, whatsapp, schedule)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        uuid(), userId, slug, company,
        'Ciudad de México', 'CDMX',
        'https://images.unsplash.com/photo-1497366216548-37526070297c?q=80&w=600',
        'https://images.unsplash.com/photo-1560250097-0b93528c311a?q=80&w=200',
        contactLine,
        phoneValue,
        phoneValue,
        'Lunes a Viernes de 9am a 6pm',
      ]);
    }

    if (needsPayment) {
      try {
        const origin = getRegisterOrigin();
        const stripe = new Stripe(admin.stripe_secret_key);
        // Consultor: cobro inmediato. Concesionaria: trial 7 días (sin cambios).
        const withTrial = role === 'concesionaria';
        const session = await stripe.checkout.sessions.create(
          buildSubscriptionCheckoutParams({
            userId,
            role,
            email: email.toLowerCase(),
            priceId,
            origin,
            withTrial,
          }),
        );
        stripeCheckoutUrl = session.url;
        stripeSessionId = session.id;
        await run('UPDATE users SET stripe_checkout_session_id = ? WHERE id = ?', [stripeSessionId, userId]).catch(() => {});
      } catch (stripeErr) {
        console.error('Stripe register error:', stripeErr);
        const user = { id: userId, email: email.toLowerCase(), role, name: displayName, status: initialStatus };
        return res.status(201).json({
          requirePayment: true,
          checkoutUrl: null,
          token: signToken(user),
          user,
          error: 'Tu cuenta se creó, pero no se pudo abrir el pago. Inicia sesión y completa el pago desde el panel.',
          details: stripeErr.message,
        });
      }

      return res.status(201).json({ requirePayment: true, checkoutUrl: stripeCheckoutUrl });
    }

    const user = { id: userId, email: email.toLowerCase(), role, name: displayName };
    res.status(201).json({ token: signToken(user), user });
  } catch (err) {
    console.error('Register error:', err);
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'El email ya está registrado' });
    }
    res.status(500).json({ error: 'Error al registrar', details: err.message });
  }
});

router.post('/send-activation-email', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email requerido' });
    const result = await sendActivationEmailByEmail(email.toLowerCase());
    if (result.sent) return res.json({ success: true });
    if (result.reason === 'already_active') {
      return res.json({ success: true, message: 'Tu cuenta ya está activa' });
    }
    if (result.reason === 'deactivated') {
      return res.status(403).json({ error: 'Cuenta desactivada. Contacta soporte.' });
    }
    return res.status(404).json({ error: 'Usuario no encontrado' });
  } catch (err) {
    console.error('send-activation-email error:', err);
    res.status(500).json({ error: 'No se pudo enviar el correo de activación' });
  }
});

router.post('/resume-payment', authRequired, async (req, res) => {
  try {
    const user = await get('SELECT id, email, name, role, status, parent_id FROM users WHERE id = ?', [req.user.id]);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (user.parent_id) {
      return res.status(403).json({ error: 'Solo el titular puede gestionar el pago' });
    }
    if (user.status === 'active') {
      return res.json({ success: true, message: 'Cuenta ya activa' });
    }

    const admin = await getPlatformStripeAdmin();
    if (!admin) return res.status(400).json({ error: 'Stripe no configurado' });

    const priceId = resolveSubscriptionPriceId(admin, user.role);
    if (!priceId) {
      return res.status(400).json({
        error: user.role === 'gestor'
          ? 'Falta el Price ID de suscripción del consultor en el panel admin'
          : 'Falta el Price ID de suscripción de la concesionaria en el panel admin',
      });
    }

    const stripe = new Stripe(admin.stripe_secret_key);
    const checkoutUrl = await createActivationCheckout(user, stripe, priceId);

    if (user.status !== 'pending_payment' && user.status !== 'deactivated') {
      await run("UPDATE users SET status = 'pending_payment' WHERE id = ?", [user.id]);
    }

    return res.json({ success: true, checkoutUrl });
  } catch (err) {
    console.error('resume-payment error:', err);
    res.status(500).json({ error: 'No se pudo generar el enlace de pago' });
  }
});

router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Usuario y contraseña requeridos' });
    }
    const identifier = String(email).trim();
    let user;
    if (identifier.includes('@')) {
      user = await get('SELECT * FROM users WHERE email = ?', [identifier.toLowerCase()]);
    } else {
      // UI de gestor/cliente permite "correo o teléfono"; el match por teléfono
      // debe incluir gestor (antes solo cliente/perito → "credenciales incorrectas"
      // con la clave bien puesta).
      const phone = normalizeMxPhone(identifier);
      if (phone) {
        const rows = await query(
          "SELECT * FROM users WHERE phone = ? AND role IN ('cliente', 'perito', 'gestor')",
          [phone],
        );
        user = rows.find((row) => bcrypt.compareSync(password, row.password_hash)) || null;
      }
    }
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: 'Credenciales incorrectas' });
    }
    await run('UPDATE users SET last_seen_at = NOW() WHERE id = ?', [user.id]).catch(() => {});
    user.last_seen_at = new Date().toISOString();
    if (user.permissions && typeof user.permissions === 'string') {
      try { user.permissions = JSON.parse(user.permissions); } catch(e){}
    }
    const subscriptionStatus = await getOrgSubscriptionStatus(user.id, user.parent_id);
    const { password_hash, status: _s, ...safe } = user;
    safe.status = subscriptionStatus;
    safe.needsLegalAcceptance = !user.terms_accepted_at || !user.privacy_accepted_at;
    if (user.parent_id) {
      const org = await get('SELECT payment_failed_count FROM users WHERE id = ?', [user.parent_id]);
      safe.payment_failed_count = org?.payment_failed_count || 0;
    } else {
      safe.payment_failed_count = user.payment_failed_count || 0;
    }
    res.json({ token: signToken(safe), user: safe });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al iniciar sesión' });
  }
});

/** Link mágico de un solo uso (cliente) → JWT de sesión */
router.post('/magic-login/:token', async (req, res) => {
  try {
    const raw = String(req.params.token || '').trim();
    if (!raw || raw.length < 32) {
      return res.status(400).json({ error: 'Link inválido' });
    }

    const user = await get(
      `SELECT * FROM users
       WHERE magic_login_token = ? AND role = 'cliente'
         AND magic_login_expires_at IS NOT NULL
         AND magic_login_expires_at > NOW()
       LIMIT 1`,
      [raw],
    );
    if (!user) {
      return res.status(401).json({ error: 'Este link ya expiró o fue usado. Inicia sesión con tu correo.' });
    }

    await run(
      'UPDATE users SET magic_login_token = NULL, magic_login_expires_at = NULL, last_seen_at = NOW() WHERE id = ?',
      [user.id],
    );

    if (user.permissions && typeof user.permissions === 'string') {
      try { user.permissions = JSON.parse(user.permissions); } catch { /* ignore */ }
    }
    const subscriptionStatus = await getOrgSubscriptionStatus(user.id, user.parent_id);
    const { password_hash, status: _s, magic_login_token, magic_login_expires_at, ...safe } = user;
    safe.status = subscriptionStatus;
    safe.needsLegalAcceptance = !user.terms_accepted_at || !user.privacy_accepted_at;
    safe.payment_failed_count = user.payment_failed_count || 0;

    res.json({ token: signToken(safe), user: safe });
  } catch (err) {
    console.error('magic-login error:', err);
    res.status(500).json({ error: 'No se pudo iniciar sesión con el link' });
  }
});

// ─── FORGOT PASSWORD ─────────────────────────────────────────
router.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email requerido' });

    const identifier = String(email).trim();
    let user;
    if (identifier.includes('@')) {
      user = await get('SELECT * FROM users WHERE email = ?', [identifier.toLowerCase()]);
    } else {
      const phone = normalizeMxPhone(identifier);
      user = phone ? await get("SELECT * FROM users WHERE role = 'cliente' AND phone = ?", [phone]) : null;
    }
    if (user && isInternalClientEmail(user.email)) {
      return res.status(400).json({ error: 'Esta cuenta entra con teléfono. Pide a tu gestoría que te genere otra clave.' });
    }
    // For security, always return success even if user not found, 
    // but in this case we return success to UI but log if not found.
    if (!user) {
      return res.json({ success: true });
    }

    // Generate random 8-char alphanumeric password
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let newPassword = '';
    for (let i = 0; i < 8; i++) {
      newPassword += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    // Hash and update
    const hash = bcrypt.hashSync(newPassword, 10);
    await run('UPDATE users SET password_hash = ? WHERE id = ?', [hash, user.id]);

    // Send email
    await sendForgotPasswordEmail(user.email, user.name, newPassword);

    res.json({ success: true });
  } catch (err) {
    console.error('Forgot password error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

router.get('/me', authRequired, async (req, res) => {
  try {
    const user = await get('SELECT id, email, role, name, avatar_url, parent_id, permissions, status, payment_failed_count, logo_url, pdf_settings, google_analytics_id, stripe_secret_key, stripe_public_key, stripe_price_id, stripe_price_id_gestor, mp_access_token, mp_public_key, page_builder_config, ai_provider, ai_api_key, chatbot_bg_color, chatbot_btn_color, chatbot_text_color, panel_assistant_enabled, panel_assistant_name, panel_assistant_position, panel_assistant_bg_color, panel_assistant_btn_color, panel_assistant_text_color, panel_assistant_font, panel_assistant_prompt, ai_training, chat_ai_auto_reply_enabled, chat_ai_inactivity_minutes, slug, description, phone, profile_type, address, map_embed_url, crm_stages, terms_accepted_at, privacy_accepted_at, last_seen_at, created_at, circulation_settings FROM users WHERE id = ?', [req.user.id]);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

    user.status = await getOrgSubscriptionStatus(user.id, user.parent_id);
    user.needsLegalAcceptance = !user.terms_accepted_at || !user.privacy_accepted_at;
    // No contamina last_seen cuando el gestor entra al panel de cliente/perito.
    if (!req.user.impersonatedBy) {
      await run('UPDATE users SET last_seen_at = NOW() WHERE id = ?', [user.id]).catch(() => {});
    }
    if (user.parent_id) {
      const org = await get('SELECT payment_failed_count FROM users WHERE id = ?', [user.parent_id]);
      user.payment_failed_count = org?.payment_failed_count || 0;
    }

    let profile = null;
    if (user.role === 'gestor') {
      const orgId = user.parent_id || user.id;
      profile = await get('SELECT * FROM gestores WHERE user_id = ?', [orgId]);
    }
    
    // Parse pdf_settings if exists
    if (user.pdf_settings && typeof user.pdf_settings === 'string') {
      try { user.pdf_settings = JSON.parse(user.pdf_settings); } catch(e){}
    }
    if (user.permissions && typeof user.permissions === 'string') {
      try { user.permissions = JSON.parse(user.permissions); } catch(e){}
    }
    if (user.page_builder_config && typeof user.page_builder_config === 'string') {
      try { user.page_builder_config = JSON.parse(user.page_builder_config); } catch(e){}
    }
    if (user.crm_stages && typeof user.crm_stages === 'string') {
      try { user.crm_stages = JSON.parse(user.crm_stages); } catch(e){}
    }
    user.crm_stages = crmStagesArrayForRole(user.role, user.crm_stages) || [];
    if (user.parent_id) {
      const orgTraining = await get('SELECT ai_training FROM users WHERE id = ?', [user.parent_id]);
      user.ai_training = orgTraining?.ai_training ?? null;
    }
    user.ai_training = parseAiTraining(user.ai_training);

    if (user.role === 'concesionaria' && user.parent_id) {
      const org = await get(`
        SELECT name, logo_url, slug, description, phone, address, map_embed_url, crm_stages,
               panel_assistant_enabled, panel_assistant_name, panel_assistant_position,
               panel_assistant_bg_color, panel_assistant_btn_color, panel_assistant_text_color,
               panel_assistant_font, panel_assistant_prompt, page_builder_config, pdf_settings
        FROM users WHERE id = ?
      `, [user.parent_id]);
      if (org) {
        user.dealer_name = org.name;
        user.logo_url = org.logo_url;
        user.slug = org.slug;
        user.description = org.description;
        user.phone = org.phone;
        user.address = org.address;
        user.map_embed_url = org.map_embed_url;
        user.panel_assistant_enabled = org.panel_assistant_enabled;
        user.panel_assistant_name = org.panel_assistant_name;
        user.panel_assistant_position = org.panel_assistant_position;
        user.panel_assistant_bg_color = org.panel_assistant_bg_color;
        user.panel_assistant_btn_color = org.panel_assistant_btn_color;
        user.panel_assistant_text_color = org.panel_assistant_text_color;
        user.panel_assistant_font = org.panel_assistant_font;
        user.panel_assistant_prompt = org.panel_assistant_prompt;
        user.page_builder_config = org.page_builder_config;
        user.pdf_settings = org.pdf_settings;
        if (org.crm_stages) {
          const orgStages = typeof org.crm_stages === 'string'
            ? (() => { try { return JSON.parse(org.crm_stages); } catch { return user.crm_stages; } })()
            : org.crm_stages;
          user.crm_stages = crmStagesArrayForRole('concesionaria', orgStages) || user.crm_stages;
        }
        if (user.pdf_settings && typeof user.pdf_settings === 'string') {
          try { user.pdf_settings = JSON.parse(user.pdf_settings); } catch(e){}
        }
        if (user.page_builder_config && typeof user.page_builder_config === 'string') {
          try { user.page_builder_config = JSON.parse(user.page_builder_config); } catch(e){}
        }
      }
    }

    res.json({ user, profile });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener perfil' });
  }
});

/** Aceptación de términos + aviso (registro propio o primer acceso de cuenta creada por gestoría). */
router.post('/accept-legal', authRequired, async (req, res) => {
  try {
    const { acceptTerms, acceptPrivacy } = req.body || {};
    if (!acceptTerms || !acceptPrivacy) {
      return res.status(400).json({
        error: 'Debes aceptar los Términos y condiciones y el Aviso de privacidad',
      });
    }
    await run(
      `UPDATE users
       SET terms_accepted_at = COALESCE(terms_accepted_at, NOW()),
           privacy_accepted_at = COALESCE(privacy_accepted_at, NOW()),
           last_seen_at = NOW()
       WHERE id = ?`,
      [req.user.id],
    );
    const user = await get(
      'SELECT id, email, role, name, terms_accepted_at, privacy_accepted_at, last_seen_at FROM users WHERE id = ?',
      [req.user.id],
    );
    res.json({
      ok: true,
      user: {
        ...user,
        needsLegalAcceptance: !user?.terms_accepted_at || !user?.privacy_accepted_at,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo guardar la aceptación' });
  }
});

router.patch('/me', authRequired, async (req, res) => {
  try {
    const updateId = req.user.parent_id || req.user.id;
    if (req.user.parent_id && !staffHasPerm(req, 'perfil')) {
      return res.status(403).json({ error: 'No tienes permiso para editar el perfil' });
    }

    const { name, avatar_url, logo_url, pdf_settings, google_analytics_id, stripe_secret_key, stripe_public_key, stripe_price_id, stripe_price_id_gestor, mp_access_token, mp_public_key, page_builder_config, ai_provider, ai_api_key, chatbot_bg_color, chatbot_btn_color, chatbot_text_color, panel_assistant_enabled, panel_assistant_name, panel_assistant_position, panel_assistant_bg_color, panel_assistant_btn_color, panel_assistant_text_color, panel_assistant_font, panel_assistant_prompt, ai_training, chat_ai_auto_reply_enabled, chat_ai_inactivity_minutes, description, phone, profile_type, address, map_embed_url, crm_stages, circulation_settings } = req.body;
    
    const sets = [];
    const params = [];
    
    if (name !== undefined) { sets.push('name = ?'); params.push(String(name || '').trim() || null); }
    if (logo_url !== undefined) { sets.push('logo_url = ?'); params.push(logo_url); }
    if (pdf_settings !== undefined) { sets.push('pdf_settings = ?'); params.push(JSON.stringify(pdf_settings)); }
    if (google_analytics_id !== undefined) { sets.push('google_analytics_id = ?'); params.push(google_analytics_id || null); }
    if (stripe_secret_key !== undefined) { sets.push('stripe_secret_key = ?'); params.push(stripe_secret_key || null); }
    if (stripe_public_key !== undefined) { sets.push('stripe_public_key = ?'); params.push(stripe_public_key || null); }
    if (stripe_price_id !== undefined) { sets.push('stripe_price_id = ?'); params.push(stripe_price_id || null); }
    if (stripe_price_id_gestor !== undefined) { sets.push('stripe_price_id_gestor = ?'); params.push(stripe_price_id_gestor || null); }
    if (mp_access_token !== undefined) { sets.push('mp_access_token = ?'); params.push(mp_access_token || null); }
    if (mp_public_key !== undefined) { sets.push('mp_public_key = ?'); params.push(mp_public_key || null); }
    if (page_builder_config !== undefined) { sets.push('page_builder_config = ?'); params.push(JSON.stringify(page_builder_config)); }
    if (ai_provider !== undefined) { sets.push('ai_provider = ?'); params.push(ai_provider || null); }
    if (ai_api_key !== undefined) { sets.push('ai_api_key = ?'); params.push(ai_api_key || null); }
    if (chatbot_bg_color !== undefined) { sets.push('chatbot_bg_color = ?'); params.push(chatbot_bg_color || '#000000'); }
    if (chatbot_btn_color !== undefined) { sets.push('chatbot_btn_color = ?'); params.push(chatbot_btn_color || '#4F46E5'); }
    if (chatbot_text_color !== undefined) { sets.push('chatbot_text_color = ?'); params.push(chatbot_text_color || '#FFFFFF'); }
    if (panel_assistant_enabled !== undefined) { sets.push('panel_assistant_enabled = ?'); params.push(panel_assistant_enabled ? 1 : 0); }
    if (panel_assistant_name !== undefined) { sets.push('panel_assistant_name = ?'); params.push((panel_assistant_name || 'VEGA').slice(0, 50)); }
    if (panel_assistant_position !== undefined) { sets.push('panel_assistant_position = ?'); params.push(panel_assistant_position || 'bottom-right'); }
    if (panel_assistant_bg_color !== undefined) { sets.push('panel_assistant_bg_color = ?'); params.push(panel_assistant_bg_color || '#0f172a'); }
    if (panel_assistant_btn_color !== undefined) { sets.push('panel_assistant_btn_color = ?'); params.push(panel_assistant_btn_color || '#4F46E5'); }
    if (panel_assistant_text_color !== undefined) { sets.push('panel_assistant_text_color = ?'); params.push(panel_assistant_text_color || '#FFFFFF'); }
    if (panel_assistant_font !== undefined) { sets.push('panel_assistant_font = ?'); params.push(panel_assistant_font || 'Spartan'); }
    if (panel_assistant_prompt !== undefined) { sets.push('panel_assistant_prompt = ?'); params.push(panel_assistant_prompt || null); }
    if (ai_training !== undefined) {
      const training = normalizeAiTraining(ai_training);
      sets.push('ai_training = ?');
      params.push(training ? JSON.stringify(training) : null);
    }
    if (chat_ai_auto_reply_enabled !== undefined) { sets.push('chat_ai_auto_reply_enabled = ?'); params.push(chat_ai_auto_reply_enabled ? 1 : 0); }
    if (chat_ai_inactivity_minutes !== undefined) {
      const mins = Math.max(5, Math.min(1440, Number(chat_ai_inactivity_minutes) || 30));
      sets.push('chat_ai_inactivity_minutes = ?');
      params.push(mins);
    }
    if (circulation_settings !== undefined) {
      const day = sanitizeRestrictionDay(circulation_settings?.restrictionDay);
      sets.push('circulation_settings = ?');
      params.push(day ? JSON.stringify({ restrictionDay: day }) : null);
    }
    if (description !== undefined) { sets.push('description = ?'); params.push(description || null); }
    if (phone !== undefined) {
      const raw = String(phone || '').trim();
      if (!raw) {
        sets.push('phone = ?');
        params.push(null);
      } else {
        const clean = normalizeMxPhone(raw);
        if (!clean) {
          return res.status(400).json({ error: 'Teléfono inválido. Usa 10 dígitos de México o número internacional con lada' });
        }
        if (req.user.role === 'cliente' || req.user.role === 'perito') {
          const taken = await get(
            'SELECT id FROM users WHERE phone = ? AND role = ? AND id != ?',
            [clean, req.user.role, req.user.id],
          );
          if (taken) return res.status(409).json({ error: 'Ese teléfono ya pertenece a otra cuenta' });
        }
        sets.push('phone = ?');
        params.push(clean);
      }
    }
    if (profile_type !== undefined) {
      const pt = String(profile_type || '').trim().toLowerCase();
      if (pt && pt !== 'fisica' && pt !== 'moral') {
        return res.status(400).json({ error: 'Tipo de perfil inválido' });
      }
      // El cliente no puede autoproclamarse persona moral (solo TVM al crear la empresa).
      if (req.user.role === 'cliente') {
        const current = await get(
          'SELECT profile_type, parent_id FROM users WHERE id = ?',
          [req.user.id],
        );
        if (current?.parent_id || current?.profile_type === 'moral_sub') {
          // Subusuario: no cambia tipo de perfil
        } else if (pt === 'moral' && current?.profile_type !== 'moral') {
          return res.status(403).json({ error: 'La persona moral solo la crea tu consultoría' });
        } else if (current?.profile_type === 'moral') {
          // Titular moral: no se degrada desde el panel
        } else {
          sets.push('profile_type = ?');
          params.push(pt === 'fisica' ? 'fisica' : null);
        }
      } else {
        sets.push('profile_type = ?');
        params.push(pt || null);
      }
    }
    if (address !== undefined) { sets.push('address = ?'); params.push(address || null); }
    if (map_embed_url !== undefined) { sets.push('map_embed_url = ?'); params.push(map_embed_url || null); }
    if (crm_stages !== undefined) {
      const existingRow = await get('SELECT crm_stages FROM users WHERE id = ?', [updateId]);
      const merged = mergeCrmStagesForSave(existingRow?.crm_stages, req.user.role, crm_stages);
      sets.push('crm_stages = ?');
      params.push(JSON.stringify(merged));
    }
    
    if (sets.length > 0) {
      params.push(updateId);
      await run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, params);
    }

    // La foto de perfil es personal: siempre se guarda en el usuario autenticado, no en la organización.
    if (avatar_url !== undefined) {
      await run('UPDATE users SET avatar_url = ? WHERE id = ?', [avatar_url || null, req.user.id]);
    }
    
    const user = await get('SELECT id, email, role, name, avatar_url, parent_id, permissions, logo_url, pdf_settings, google_analytics_id, stripe_secret_key, stripe_public_key, stripe_price_id, stripe_price_id_gestor, mp_access_token, mp_public_key, page_builder_config, ai_provider, ai_api_key, chatbot_bg_color, chatbot_btn_color, chatbot_text_color, panel_assistant_enabled, panel_assistant_name, panel_assistant_position, panel_assistant_bg_color, panel_assistant_btn_color, panel_assistant_text_color, panel_assistant_font, panel_assistant_prompt, ai_training, chat_ai_auto_reply_enabled, chat_ai_inactivity_minutes, slug, description, phone, profile_type, address, map_embed_url, crm_stages, created_at FROM users WHERE id = ?', [req.user.id]);
    
    if (user.pdf_settings && typeof user.pdf_settings === 'string') {
      try { user.pdf_settings = JSON.parse(user.pdf_settings); } catch(e){}
    }
    if (user.page_builder_config && typeof user.page_builder_config === 'string') {
      try { user.page_builder_config = JSON.parse(user.page_builder_config); } catch(e){}
    }
    if (user.permissions && typeof user.permissions === 'string') {
      try { user.permissions = JSON.parse(user.permissions); } catch(e){}
    }
    if (user.crm_stages && typeof user.crm_stages === 'string') {
      try { user.crm_stages = JSON.parse(user.crm_stages); } catch(e){}
    }
    user.crm_stages = crmStagesArrayForRole(user.role, user.crm_stages) || [];
    if (user.parent_id) {
      const orgTraining = await get('SELECT ai_training FROM users WHERE id = ?', [user.parent_id]);
      user.ai_training = orgTraining?.ai_training ?? null;
    }
    user.ai_training = parseAiTraining(user.ai_training);

    console.log('[DEBUG] PATCH /me success, returning user');
    res.json({ user });
  } catch (err) {
    console.error('[DEBUG] PATCH /me ERROR:', err);
    res.status(500).json({ error: 'Error al actualizar usuario', details: err.message });
  }
});

router.patch('/change-password', authRequired, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({ error: 'La nueva contraseña debe tener al menos 6 caracteres.' });
    }

    const user = await get('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

    // If they have a real password (not forced provisional), validate current
    if (currentPassword) {
      const valid = bcrypt.compareSync(currentPassword, user.password_hash);
      if (!valid) return res.status(401).json({ error: 'Contraseña actual incorrecta.' });
    }

    const hash = bcrypt.hashSync(newPassword, 10);
    await run('UPDATE users SET password_hash = ? WHERE id = ?', [hash, req.user.id]);

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al cambiar contraseña' });
  }
});

router.patch('/change-email', authRequired, async (req, res) => {
  try {
    const rawEmail = String(req.body?.email || '').trim().toLowerCase();
    const currentPassword = req.body?.currentPassword;

    if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      return res.status(400).json({ error: 'Ingresa un correo válido.' });
    }
    if (!currentPassword) {
      return res.status(400).json({ error: 'Confirma tu contraseña actual para cambiar el correo.' });
    }

    const row = await get(
      'SELECT id, email, role, name, password_hash, parent_id, permissions, status, payment_failed_count FROM users WHERE id = ?',
      [req.user.id],
    );
    if (!row) return res.status(404).json({ error: 'Usuario no encontrado' });

    const valid = bcrypt.compareSync(currentPassword, row.password_hash);
    if (!valid) return res.status(401).json({ error: 'Contraseña actual incorrecta.' });

    if (rawEmail === String(row.email || '').toLowerCase()) {
      return res.status(400).json({ error: 'El nuevo correo es igual al actual.' });
    }

    const taken = await get('SELECT id FROM users WHERE email = ? AND id <> ?', [rawEmail, row.id]);
    if (taken) {
      return res.status(409).json({ error: 'Ese correo ya está registrado.' });
    }

    const oldEmail = row.email;
    await run('UPDATE users SET email = ? WHERE id = ?', [rawEmail, row.id]);

    // Los trámites del cliente se resuelven por contacts.email: hay que sincronizar.
    if (row.role === 'cliente' && oldEmail) {
      await run(
        'UPDATE contacts SET email = ? WHERE LOWER(email) = LOWER(?)',
        [rawEmail, oldEmail],
      );
    }

    if (row.permissions && typeof row.permissions === 'string') {
      try { row.permissions = JSON.parse(row.permissions); } catch { /* ignore */ }
    }

    const subscriptionStatus = await getOrgSubscriptionStatus(row.id, row.parent_id);
    const { password_hash, status: _s, ...safe } = row;
    safe.email = rawEmail;
    safe.status = subscriptionStatus;
    if (row.parent_id) {
      const org = await get('SELECT payment_failed_count FROM users WHERE id = ?', [row.parent_id]);
      safe.payment_failed_count = org?.payment_failed_count || 0;
    } else {
      safe.payment_failed_count = row.payment_failed_count || 0;
    }

    res.json({ token: signToken(safe), user: safe });
  } catch (err) {
    console.error(err);
    if (err?.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Ese correo ya está registrado.' });
    }
    res.status(500).json({ error: 'Error al cambiar el correo.' });
  }
});

// Renovar JWT (sliding session) para mantener la sesión activa mientras el usuario usa la app
router.post('/refresh', authRequired, async (req, res) => {
  try {
    if (req.user?.impersonatedBy) {
      return res.status(400).json({ error: 'Sesión temporal no renovable.' });
    }
    const row = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!row) return res.status(401).json({ error: 'Usuario no encontrado.' });
    if (row.status === 'deactivated') {
      return res.status(401).json({ error: 'Cuenta desactivada.' });
    }

    if (row.permissions && typeof row.permissions === 'string') {
      try { row.permissions = JSON.parse(row.permissions); } catch { /* ignore */ }
    }

    const subscriptionStatus = await getOrgSubscriptionStatus(row.id, row.parent_id);
    const { password_hash, status: _s, ...safe } = row;
    safe.status = subscriptionStatus;
    if (row.parent_id) {
      const org = await get('SELECT payment_failed_count FROM users WHERE id = ?', [row.parent_id]);
      safe.payment_failed_count = org?.payment_failed_count || 0;
    } else {
      safe.payment_failed_count = row.payment_failed_count || 0;
    }

    res.json({ token: signToken(safe), user: safe });
  } catch (err) {
    console.error('auth refresh error:', err);
    res.status(500).json({ error: 'No se pudo renovar la sesión.' });
  }
});

export default router;
