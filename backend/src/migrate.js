import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import { v4 as uuid } from 'uuid';
import dotenv from 'dotenv';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function migrate() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: true,
  });

  const sql = fs.readFileSync(path.join(__dirname, '..', 'sql', 'migration-v2.sql'), 'utf8');
  const statements = sql.split(';').map(s => s.trim()).filter(Boolean);

  for (const stmt of statements) {
    if (stmt.includes('ADD COLUMN IF NOT EXISTS')) {
      try {
        await conn.query('USE tramites_vehiculares');
        await conn.query("ALTER TABLE autos ADD COLUMN status ENUM('draft', 'published', 'baja') DEFAULT 'published' AFTER dealer_name");
      } catch (e) {
        if (e.code !== 'ER_DUP_FIELDNAME') throw e;
      }
      continue;
    }
    try {
      await conn.query(stmt);
    } catch (e) {
      if (['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) continue;
      throw e;
    }
  }

  await conn.query('USE tramites_vehiculares');

  const [adminRows] = await conn.query("SELECT id FROM users WHERE email = 'admin@demo.com'");
  if (!adminRows.length) {
    const hash = bcrypt.hashSync('demo1234', 10);
    await conn.query('INSERT INTO users (id, email, password_hash, role, name) VALUES (?, ?, ?, ?, ?)',
      [uuid(), 'admin@demo.com', hash, 'admin', 'Super Admin']);
    console.log('Usuario admin creado: admin@demo.com / demo1234');
  }

  const [reviewRows] = await conn.query('SELECT COUNT(*) as c FROM concesionaria_reviews');
  if (reviewRows[0].c === 0) {
    const [dealers] = await conn.query("SELECT id FROM users WHERE email = 'concesionaria@demo.com'");
    if (dealers.length) {
      await conn.query('INSERT INTO concesionaria_reviews (id, user_id, author, rating, comment) VALUES (?, ?, ?, ?, ?)',
        [uuid(), dealers[0].id, 'Carlos Ruiz', 5, 'Excelente atención y autos impecables.']);
      await conn.query('INSERT INTO concesionaria_reviews (id, user_id, author, rating, comment) VALUES (?, ?, ?, ?, ?)',
        [uuid(), dealers[0].id, 'Laura Méndez', 4, 'Buen servicio, respondieron rápido mis preguntas.']);
    }
  }

  const [inqRows] = await conn.query('SELECT COUNT(*) as c FROM auto_inquiries');
  if (inqRows[0].c === 0) {
    const [autos] = await conn.query("SELECT id, user_id FROM autos WHERE status = 'published' LIMIT 1");
    if (autos.length) {
      await conn.query(`
        INSERT INTO auto_inquiries (id, auto_id, user_id, client_name, client_email, message, status)
        VALUES (?, ?, ?, ?, ?, ?, 'nuevo')
      `, [uuid(), autos[0].id, autos[0].user_id, 'Pedro Sánchez', 'pedro@email.com', '¿El vehículo sigue disponible? ¿Aceptan financiamiento?']);
    }
  }

  await conn.end();
  console.log('Migración v2 aplicada.');

  // v3: panel themes
  const v3Path = path.join(__dirname, '..', 'sql', 'migration-v3.sql');
  if (fs.existsSync(v3Path)) {
    const v3 = fs.readFileSync(v3Path, 'utf8');
    const conn2 = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      multipleStatements: true,
    });
    for (const stmt of v3.split(';').map(s => s.trim()).filter(Boolean)) {
      try { await conn2.query(stmt); } catch (e) {
        if (!['ER_DUP_ENTRY'].includes(e.code)) throw e;
      }
    }
    await conn2.end();
    console.log('Migración v3 (paneles) aplicada.');
  }

  // v4: CRM
  const v4Path = path.join(__dirname, '..', 'sql', 'migration-v4-crm.sql');
  if (fs.existsSync(v4Path)) {
    const v4 = fs.readFileSync(v4Path, 'utf8');
    const conn3 = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      multipleStatements: true,
    });
    for (const stmt of v4.split(';').map(s => s.trim()).filter(Boolean)) {
      try { await conn3.query(stmt); } catch (e) {
        if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
      }
    }
    const alterCols = [
      "ALTER TABLE solicitudes ADD COLUMN client_email VARCHAR(255)",
      "ALTER TABLE solicitudes ADD COLUMN client_phone VARCHAR(50)",
      "ALTER TABLE solicitudes ADD COLUMN deal_id VARCHAR(36) NULL",
      "ALTER TABLE auto_inquiries ADD COLUMN deal_id VARCHAR(36) NULL",
    ];
    for (const stmt of alterCols) {
      try { await conn3.query(`USE tramites_vehiculares; ${stmt}`); } catch (e) {
        if (e.code !== 'ER_DUP_FIELDNAME') throw e;
      }
    }
    await conn3.end();
    console.log('Migración v4 (CRM) aplicada.');

    // Backfill one-shot: si corre en cada restart recrea trámites borrados
    // desde solicitudes huérfanas (sin crm_deals.ref_id).
    const connBackfill = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'tramites_vehiculares',
    });
    await connBackfill.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id VARCHAR(64) PRIMARY KEY,
        applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const [backfillDone] = await connBackfill.query(
      "SELECT id FROM schema_migrations WHERE id = 'v4_crm_deals_backfill'",
    );
    if (!backfillDone.length) {
      const { backfillCrmDeals } = await import('./crm/backfill.js');
      await backfillCrmDeals();
      await connBackfill.query(
        "INSERT IGNORE INTO schema_migrations (id) VALUES ('v4_crm_deals_backfill')",
      );
      console.log('CRM backfill completado (one-shot).');
    } else {
      console.log('CRM backfill ya aplicado — sin recrear trámites.');
    }
    await connBackfill.end();
  }

  // v5: CRM fase 2 — tareas, lost_reason, first_response_at
  const v5Path = path.join(__dirname, '..', 'sql', 'migration-v5-crm-phase2.sql');
  if (fs.existsSync(v5Path)) {
    const v5 = fs.readFileSync(v5Path, 'utf8');
    const conn4 = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      multipleStatements: true,
    });
    for (const stmt of v5.split(';').map(s => s.trim()).filter(Boolean)) {
      try { await conn4.query(stmt); } catch (e) {
        if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
      }
    }
    const v5Cols = [
      'ALTER TABLE crm_deals ADD COLUMN lost_reason VARCHAR(255) NULL',
      'ALTER TABLE crm_deals ADD COLUMN first_response_at DATETIME NULL',
    ];
    for (const stmt of v5Cols) {
      try { await conn4.query(`USE tramites_vehiculares; ${stmt}`); } catch (e) {
        if (e.code !== 'ER_DUP_FIELDNAME') throw e;
      }
    }
    await conn4.end();
    console.log('Migración v5 (CRM fase 2) aplicada.');
  }

  // v6: CRM fase 3.1 — Cotizaciones
  const v6Path = path.join(__dirname, '..', 'sql', 'migration-v6-crm-phase3-quotes.sql');
  if (fs.existsSync(v6Path)) {
    const v6 = fs.readFileSync(v6Path, 'utf8');
    const conn5 = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      multipleStatements: true,
    });
    for (const stmt of v6.split(';').map(s => s.trim()).filter(Boolean)) {
      try { await conn5.query(stmt); } catch (e) {
        if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
      }
    }
    const v6Cols = [
      'ALTER TABLE crm_deals ADD COLUMN down_payment DECIMAL(14,2) NULL',
      'ALTER TABLE crm_deals ADD COLUMN trade_in_value DECIMAL(14,2) NULL',
      'ALTER TABLE crm_deals ADD COLUMN term_months INT NULL',
    ];
    for (const stmt of v6Cols) {
      try { await conn5.query(`USE tramites_vehiculares; ${stmt}`); } catch (e) {
        if (e.code !== 'ER_DUP_FIELDNAME') throw e;
      }
    }
    
    // v13: Multiuser
    const [colsV13] = await conn5.query("SHOW COLUMNS FROM users LIKE 'parent_id'");
    if (colsV13.length === 0) {
      console.log('Aplicando migración V13 (Multiuser)...');
      const sqlV13 = fs.readFileSync(path.join(__dirname, '..', 'sql', 'migration-v13-multiuser.sql'), 'utf8');
      for (const stmt of sqlV13.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn5.query(stmt); } catch (e) {
          if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
    }

    await conn5.end();
    console.log('Migración v6 (CRM Cotizaciones) aplicada.');
  }

  // v7: Logos
  const v7Path = path.join(__dirname, '..', 'sql', 'migration-v7-logos.sql');
  if (fs.existsSync(v7Path)) {
    const v7 = fs.readFileSync(v7Path, 'utf8');
    const conn6 = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      multipleStatements: true,
    });
    for (const stmt of v7.split(';').map(s => s.trim()).filter(Boolean)) {
      if (stmt.includes('ADD COLUMN IF NOT EXISTS') || stmt.includes('ADD COLUMN')) {
        try { await conn6.query(stmt); } catch (e) {
          if (e.code !== 'ER_DUP_FIELDNAME') throw e;
        }
      } else {
        try { await conn6.query(stmt); } catch (e) {
          if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
    }
    await conn6.end();
    console.log('Migración v7 (Logos) aplicada.');
  }
    // v8: PDF settings
    const v8Path = path.join(__dirname, '..', 'sql', 'migration-v8-pdf-settings.sql');
    if (fs.existsSync(v8Path)) {
      const v8 = fs.readFileSync(v8Path, 'utf8');
      const conn7 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      for (const stmt of v8.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN IF NOT EXISTS') || stmt.includes('ADD COLUMN')) {
          try { await conn7.query(stmt); } catch (e) {
            if (e.code !== 'ER_DUP_FIELDNAME') throw e;
          }
        } else {
          try { await conn7.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn7.end();
      console.log('Migración v8 (PDF Settings) aplicada.');
    }

    // v9: Documents
    const v9Path = path.join(__dirname, '..', 'sql', 'migration-v9-documents.sql');
    if (fs.existsSync(v9Path)) {
      const v9 = fs.readFileSync(v9Path, 'utf8');
      const conn8 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      for (const stmt of v9.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN IF NOT EXISTS') || stmt.includes('ADD COLUMN')) {
          try { await conn8.query(stmt); } catch (e) {
            if (e.code !== 'ER_DUP_FIELDNAME') throw e;
          }
        } else {
          try { await conn8.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn8.end();
      console.log('Migración v9 (Documentos) aplicada.');
    }

    // v10: Tracking Code
    const v10Path = path.join(__dirname, '..', 'sql', 'migration-v10-tracking.sql');
    if (fs.existsSync(v10Path)) {
      const v10 = fs.readFileSync(v10Path, 'utf8');
      const conn9 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      for (const stmt of v10.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN IF NOT EXISTS') || stmt.includes('ADD COLUMN')) {
          try { await conn9.query(stmt); } catch (e) {
            if (e.code !== 'ER_DUP_FIELDNAME') throw e;
          }
        } else {
          try { await conn9.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn9.end();
      console.log('Migración v10 (Tracking Code) aplicada.');
    }

    // v11: Reviews deal_id
    const v11Path = path.join(__dirname, '..', 'sql', 'migration-v11-reviews.sql');
    if (fs.existsSync(v11Path)) {
      const v11 = fs.readFileSync(v11Path, 'utf8');
      const conn10 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      for (const stmt of v11.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN IF NOT EXISTS') || stmt.includes('ADD COLUMN')) {
          try { await conn10.query(stmt); } catch (e) {
            if (e.code !== 'ER_DUP_FIELDNAME') throw e;
          }
        } else {
          try { await conn10.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn10.end();
      console.log('Migración v11 (Reviews deal_id) aplicada.');
    }

    // v12: Notifications
    const v12Path = path.join(__dirname, '..', 'sql', 'migration-v12-notifications.sql');
    if (fs.existsSync(v12Path)) {
      const v12 = fs.readFileSync(v12Path, 'utf8');
      const conn11 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      for (const stmt of v12.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn11.query(stmt); } catch (e) {
          if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn11.end();
      console.log('Migración v12 (Notificaciones) aplicada.');
    }

    // v14: Finances
    const v14Path = path.join(__dirname, '..', 'sql', 'migration-v14-finances.sql');
    if (fs.existsSync(v14Path)) {
      const v14 = fs.readFileSync(v14Path, 'utf8');
      const conn12 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      for (const stmt of v14.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn12.query(stmt); } catch (e) {
          if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn12.end();
      console.log('Migración v14 (Finanzas) aplicada.');
    }

    // v15: Analytics
    const v15Path = path.join(__dirname, '..', 'sql', 'migration-v15-analytics.sql');
    if (fs.existsSync(v15Path)) {
      const v15 = fs.readFileSync(v15Path, 'utf8');
      const conn13 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      for (const stmt of v15.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN IF NOT EXISTS') || stmt.includes('ADD COLUMN')) {
          try { await conn13.query(stmt); } catch (e) {
            if (e.code !== 'ER_DUP_FIELDNAME') throw e;
          }
        } else {
          try { await conn13.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn13.end();
      console.log('Migración v15 (Analytics) aplicada.');
    }

    // v16: Stripe
    const v16Path = path.join(__dirname, '..', 'sql', 'migration-v16-stripe.sql');
    if (fs.existsSync(v16Path)) {
      const v16 = fs.readFileSync(v16Path, 'utf8');
      const conn14 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn14.query('USE tramites_vehiculares');
      for (const stmt of v16.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN IF NOT EXISTS') || stmt.includes('ADD COLUMN')) {
          try { await conn14.query(stmt); } catch (e) {
            if (e.code !== 'ER_DUP_FIELDNAME') throw e;
          }
        } else {
          try { await conn14.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn14.end();
      console.log('Migración v16 (Stripe) aplicada.');
    }
    // v18: AI Config & Client Portal Chat
    const v18Path = path.join(__dirname, '..', 'sql', 'migration-v18-ai-and-client.sql');
    if (fs.existsSync(v18Path)) {
      const v18 = fs.readFileSync(v18Path, 'utf8');
      const conn15 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn15.query('USE tramites_vehiculares');
      for (const stmt of v18.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN') || stmt.includes('CREATE TABLE')) {
          try { await conn15.query(stmt); } catch (e) {
            if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
          }
        } else {
          try { await conn15.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn15.end();
      console.log('Migración v18 (AI & Client Portal) aplicada.');
    }
    // v19: Chatbot Colors
    const v19Path = path.join(__dirname, '..', 'sql', 'migration-v19-chatbot-colors.sql');
    if (fs.existsSync(v19Path)) {
      const v19 = fs.readFileSync(v19Path, 'utf8');
      const conn16 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn16.query('USE tramites_vehiculares');
      for (const stmt of v19.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN')) {
          try { await conn16.query(stmt); } catch (e) {
            if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
          }
        } else {
          try { await conn16.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn16.end();
      console.log('Migración v19 (Chatbot Colors) aplicada.');
    }
    // v20: Stripe Subscriptions
    const v20Path = path.join(__dirname, '..', 'sql', 'migration-v20-stripe-subscriptions.sql');
    if (fs.existsSync(v20Path)) {
      const v20 = fs.readFileSync(v20Path, 'utf8');
      const conn17 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn17.query('USE tramites_vehiculares');
      for (const stmt of v20.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN')) {
          try { await conn17.query(stmt); } catch (e) {
            if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
          }
        } else {
          try { await conn17.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn17.end();
      console.log('Migración v20 (Stripe Subscriptions) aplicada.');
    }
    // v21: Dealer Profile & Google Maps
    const v21Path = path.join(__dirname, '..', 'sql', 'migration-v21-dealer-profile.sql');
    if (fs.existsSync(v21Path)) {
      const v21 = fs.readFileSync(v21Path, 'utf8');
      const conn18 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn18.query('USE tramites_vehiculares');
      for (const stmt of v21.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN')) {
          try { await conn18.query(stmt); } catch (e) {
            if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
          }
        } else {
          try { await conn18.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      // Generate slugs for existing concesionarias that don't have one
      await conn18.query(`
        UPDATE users SET slug = CONCAT(LOWER(REGEXP_REPLACE(TRIM(name), '[^a-zA-Z0-9]+', '-')), '-', SUBSTR(id, 1, 6))
        WHERE role = 'concesionaria' AND (slug IS NULL OR slug = '')
      `);
      await conn18.end();
      console.log('Migración v21 (Dealer Profile & Google Maps) aplicada.');
    }

    // v23: Finances v2 — payment_method + fin_payment_methods
    const v23Path = path.join(__dirname, '..', 'sql', 'migration-v23-finances-v2.sql');
    if (fs.existsSync(v23Path)) {
      const v23 = fs.readFileSync(v23Path, 'utf8');
      const conn19 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn19.query('USE tramites_vehiculares');
      for (const stmt of v23.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN')) {
          try { await conn19.query(stmt); } catch (e) {
            if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
          }
        } else {
          try { await conn19.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn19.end();
      console.log('Migración v23 (Finanzas v2) aplicada.');
    }

    // v24: gestor_services required_documents
    const v24Path = path.join(__dirname, '..', 'sql', 'migration-v24-required-documents.sql');
    if (fs.existsSync(v24Path)) {
      const v24 = fs.readFileSync(v24Path, 'utf8');
      const conn20 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn20.query('USE tramites_vehiculares');
      for (const stmt of v24.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN')) {
          try { await conn20.query(stmt); } catch (e) {
            if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
          }
        } else {
          try { await conn20.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn20.end();
      console.log('Migración v24 (gestor_services required_documents) aplicada.');
    }

    // v25: automations
    const v25Path = path.join(__dirname, '..', 'sql', 'migration-v25-automations.sql');
    if (fs.existsSync(v25Path)) {
      const v25 = fs.readFileSync(v25Path, 'utf8');
      const conn21 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn21.query('USE tramites_vehiculares');
      for (const stmt of v25.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN')) {
          try { await conn21.query(stmt); } catch (e) {
            if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
          }
        } else {
          try { await conn21.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn21.end();
      console.log('Migración v25 (CRM automations) aplicada.');
    }

    // v26: documents
    const v26Path = path.join(__dirname, '..', 'sql', 'migration-v26-documents.sql');
    if (fs.existsSync(v26Path)) {
      const v26 = fs.readFileSync(v26Path, 'utf8');
      const conn22 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn22.query('USE tramites_vehiculares');
      for (const stmt of v26.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN')) {
          try { await conn22.query(stmt); } catch (e) {
            if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
          }
        } else {
          try { await conn22.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn22.end();
      console.log('Migración v26 (deal_documents) aplicada.');
    }

    const v27Path = path.join(__dirname, '..', 'sql', 'migration-v27-panel-assistant.sql');
    if (fs.existsSync(v27Path)) {
      const v27 = fs.readFileSync(v27Path, 'utf8');
      const conn23 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn23.query('USE tramites_vehiculares');
      for (const stmt of v27.split(';').map(s => s.trim()).filter(Boolean)) {
        if (stmt.includes('ADD COLUMN')) {
          try { await conn23.query(stmt); } catch (e) {
            if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
          }
        } else {
          try { await conn23.query(stmt); } catch (e) {
            if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
          }
        }
      }
      await conn23.end();
      console.log('Migración v27 (panel assistant) aplicada.');
    }

    const v28Path = path.join(__dirname, '..', 'sql', 'migration-v28-ga-oauth.sql');
    if (fs.existsSync(v28Path)) {
      const v28 = fs.readFileSync(v28Path, 'utf8');
      const conn24 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn24.query('USE tramites_vehiculares');
      for (const stmt of v28.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn24.query(stmt); } catch (e) {
          if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn24.end();
      console.log('Migración v28 (GA OAuth) aplicada.');
    }

    const v29Path = path.join(__dirname, '..', 'sql', 'migration-v29-ga-credentials.sql');
    if (fs.existsSync(v29Path)) {
      const v29 = fs.readFileSync(v29Path, 'utf8');
      const conn25 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn25.query('USE tramites_vehiculares');
      for (const stmt of v29.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn25.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn25.end();
      console.log('Migración v29 (GA credentials DB) aplicada.');
    }

    const v30Path = path.join(__dirname, '..', 'sql', 'migration-v30-auto-private-docs.sql');
    if (fs.existsSync(v30Path)) {
      const v30 = fs.readFileSync(v30Path, 'utf8');
      const conn26 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn26.query('USE tramites_vehiculares');
      for (const stmt of v30.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn26.query(stmt); } catch (e) {
          if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn26.end();
      console.log('Migración v30 (auto private docs) aplicada.');
    }

    const v31Path = path.join(__dirname, '..', 'sql', 'migration-v31-auto-video.sql');
    if (fs.existsSync(v31Path)) {
      const v31 = fs.readFileSync(v31Path, 'utf8');
      const conn27 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn27.query('USE tramites_vehiculares');
      for (const stmt of v31.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn27.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
        }
      }
      await conn27.end();
      console.log('Migración v31 (auto video) aplicada.');
    }

    const v32Path = path.join(__dirname, '..', 'sql', 'migration-v32-fin-referencia.sql');
    if (fs.existsSync(v32Path)) {
      const v32 = fs.readFileSync(v32Path, 'utf8');
      const conn32 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn32.query('USE tramites_vehiculares');
      for (const stmt of v32.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn32.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
        }
      }
      await conn32.end();
      console.log('Migración v32 (fin referencia) aplicada.');
    }

    const v33Path = path.join(__dirname, '..', 'sql', 'migration-v33-assistant-font.sql');
    if (fs.existsSync(v33Path)) {
      const v33 = fs.readFileSync(v33Path, 'utf8');
      const conn33 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn33.query('USE tramites_vehiculares');
      for (const stmt of v33.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn33.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
        }
      }
      await conn33.end();
      console.log('Migración v33 (assistant font) aplicada.');
    }

    const v34Path = path.join(__dirname, '..', 'sql', 'migration-v34-assistant-prompt.sql');
    if (fs.existsSync(v34Path)) {
      const v34 = fs.readFileSync(v34Path, 'utf8');
      const conn34 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn34.query('USE tramites_vehiculares');
      for (const stmt of v34.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn34.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
        }
      }
      await conn34.end();
      console.log('Migración v34 (assistant prompt) aplicada.');
    }

    const v36Path = path.join(__dirname, '..', 'sql', 'migration-v36-crm-doc-notes.sql');
    if (fs.existsSync(v36Path)) {
      const v36 = fs.readFileSync(v36Path, 'utf8');
      const conn36 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn36.query('USE tramites_vehiculares');
      for (const stmt of v36.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn36.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
        }
      }
      await conn36.end();
      console.log('Migración v36 (crm doc notes) aplicada.');
    }

    const v37Path = path.join(__dirname, '..', 'sql', 'migration-v37-gestor-gallery.sql');
    if (fs.existsSync(v37Path)) {
      const v37 = fs.readFileSync(v37Path, 'utf8');
      const conn37 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn37.query('USE tramites_vehiculares');
      for (const stmt of v37.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn37.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
        }
      }
      await conn37.end();
      console.log('Migración v37 (gestor gallery) aplicada.');
    }

    const v38Path = path.join(__dirname, '..', 'sql', 'migration-v38-gestor-service-price-null.sql');
    if (fs.existsSync(v38Path)) {
      const v38 = fs.readFileSync(v38Path, 'utf8');
      const conn38 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn38.query('USE tramites_vehiculares');
      for (const stmt of v38.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn38.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
        }
      }
      await conn38.end();
      console.log('Migración v38 (gestor service price nullable) aplicada.');
    }

    const v39Path = path.join(__dirname, '..', 'sql', 'migration-v39-contact-vehicles.sql');
    if (fs.existsSync(v39Path)) {
      const v39 = fs.readFileSync(v39Path, 'utf8');
      const conn39 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn39.query('USE tramites_vehiculares');
      for (const stmt of v39.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn39.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn39.end();
      console.log('Migración v39 (contact vehicles) aplicada.');
    }

    const v40Path = path.join(__dirname, '..', 'sql', 'migration-v40-gestor-service-sort.sql');
    if (fs.existsSync(v40Path)) {
      const v40 = fs.readFileSync(v40Path, 'utf8');
      const conn40 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn40.query('USE tramites_vehiculares');
      // Nunca reordenar alfabéticamente en cada arranque del contenedor:
      // el CMD corre migrate.js siempre y eso pisaba el orden manual del gestor.
      await conn40.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          id VARCHAR(64) PRIMARY KEY,
          applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      const [v40Done] = await conn40.query(
        "SELECT id FROM schema_migrations WHERE id = 'v40_gestor_service_sort'",
      );
      for (const stmt of v40.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn40.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME'].includes(e.code)) throw e;
        }
      }
      if (!v40Done.length) {
        const [gestorRows] = await conn40.query('SELECT DISTINCT gestor_id FROM gestor_services');
        for (const row of gestorRows) {
          const [services] = await conn40.query(
            'SELECT id FROM gestor_services WHERE gestor_id = ? ORDER BY sort_order ASC, name ASC',
            [row.gestor_id],
          );
          for (let i = 0; i < services.length; i++) {
            await conn40.query('UPDATE gestor_services SET sort_order = ? WHERE id = ?', [i, services[i].id]);
          }
        }
        await conn40.query(
          "INSERT IGNORE INTO schema_migrations (id) VALUES ('v40_gestor_service_sort')",
        );
        console.log('Migración v40 (gestor service sort) backfill único aplicado.');
      } else {
        console.log('Migración v40 (gestor service sort) ya aplicada — sin tocar sort_order.');
      }
      await conn40.end();
    }
    
    const v41Path = path.join(__dirname, '..', 'sql', 'migration-v41-mercadopago.sql');
    if (fs.existsSync(v41Path)) {
      const v41 = fs.readFileSync(v41Path, 'utf8');
      const conn41 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn41.query('USE tramites_vehiculares');
      for (const stmt of v41.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn41.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn41.end();
      console.log('Migración v41 (MercadoPago) aplicada.');
    }

    const v42Path = path.join(__dirname, '..', 'sql', 'migration-v42-deal-invoices.sql');
    if (fs.existsSync(v42Path)) {
      const v42 = fs.readFileSync(v42Path, 'utf8');
      const conn42 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn42.query('USE tramites_vehiculares');
      for (const stmt of v42.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn42.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn42.end();
      console.log('Migración v42 (deal invoices) aplicada.');
    }

    const v43Path = path.join(__dirname, '..', 'sql', 'migration-v43-client-wallet.sql');
    if (fs.existsSync(v43Path)) {
      const v43 = fs.readFileSync(v43Path, 'utf8');
      const conn43 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn43.query('USE tramites_vehiculares');
      for (const stmt of v43.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn43.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn43.end();
      console.log('Migración v43 (client wallet) aplicada.');
    }

    const v44Path = path.join(__dirname, '..', 'sql', 'migration-v44-quote-checklists.sql');
    if (fs.existsSync(v44Path)) {
      const v44 = fs.readFileSync(v44Path, 'utf8');
      const conn44 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn44.query('USE tramites_vehiculares');
      for (const stmt of v44.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn44.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn44.end();
      console.log('Migración v44 (quote checklists) aplicada.');
    }

    const v45Path = path.join(__dirname, '..', 'sql', 'migration-v45-contact-vehicle-documents.sql');
    if (fs.existsSync(v45Path)) {
      const v45 = fs.readFileSync(v45Path, 'utf8');
      const conn45 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn45.query('USE tramites_vehiculares');
      for (const stmt of v45.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn45.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn45.end();
      console.log('Migración v45 (contact vehicle documents) aplicada.');
    }

    const v46Path = path.join(__dirname, '..', 'sql', 'migration-v46-vehicle-make-model-year.sql');
    if (fs.existsSync(v46Path)) {
      const v46 = fs.readFileSync(v46Path, 'utf8');
      const conn46 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn46.query('USE tramites_vehiculares');
      for (const stmt of v46.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn46.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn46.end();
      console.log('Migración v46 (vehicle make model year) aplicada.');
    }

    const v47Path = path.join(__dirname, '..', 'sql', 'migration-v47-user-avatar.sql');
    if (fs.existsSync(v47Path)) {
      const v47 = fs.readFileSync(v47Path, 'utf8');
      const conn47 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn47.query('USE tramites_vehiculares');
      for (const stmt of v47.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn47.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn47.end();
      console.log('Migración v47 (user avatar) aplicada.');
    }

    const v48Path = path.join(__dirname, '..', 'sql', 'migration-v48-vehicle-insurance-tenencia.sql');
    if (fs.existsSync(v48Path)) {
      const v48 = fs.readFileSync(v48Path, 'utf8');
      const conn48 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn48.query('USE tramites_vehiculares');
      for (const stmt of v48.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn48.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn48.end();
      console.log('Migración v48 (vehicle insurance & tenencia) aplicada.');
    }

    const v49Path = path.join(__dirname, '..', 'sql', 'migration-v49-tenencia-year.sql');
    if (fs.existsSync(v49Path)) {
      const v49 = fs.readFileSync(v49Path, 'utf8');
      const conn49 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn49.query('USE tramites_vehiculares');
      for (const stmt of v49.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn49.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR'].includes(e.code)) throw e;
        }
      }
      await conn49.end();
      console.log('Migración v49 (tenencia year) aplicada.');
    }

    const v50Path = path.join(__dirname, '..', 'sql', 'migration-v50-deal-assignment.sql');
    if (fs.existsSync(v50Path)) {
      const v50 = fs.readFileSync(v50Path, 'utf8');
      const conn50 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn50.query('USE tramites_vehiculares');
      for (const stmt of v50.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn50.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn50.end();
      console.log('Migración v50 (deal assignment) aplicada.');
    }

    const v51Path = path.join(__dirname, '..', 'sql', 'migration-v51-pipeline-separation.sql');
    if (fs.existsSync(v51Path)) {
      const v51 = fs.readFileSync(v51Path, 'utf8');
      const conn51 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn51.query('USE tramites_vehiculares');
      for (const stmt of v51.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn51.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn51.end();
      console.log('Migración v51 (pipeline separation) aplicada.');
    }

    const v52Path = path.join(__dirname, '..', 'sql', 'migration-v52-gestor-phone-whatsapp.sql');
    if (fs.existsSync(v52Path)) {
      const v52 = fs.readFileSync(v52Path, 'utf8');
      const conn52 = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        multipleStatements: true,
      });
      await conn52.query('USE tramites_vehiculares');
      for (const stmt of v52.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn52.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn52.end();
      console.log('Migración v52 (gestor phone/whatsapp sync) aplicada.');
    }

    const v53Path = path.join(__dirname, '..', 'sql', 'migration-v53-chat-ai-auto-reply.sql');
    if (fs.existsSync(v53Path)) {
      const v53 = fs.readFileSync(v53Path, 'utf8');
      const conn53 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v53.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn53.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn53.end();
      console.log('Migración v53 (chat AI auto-reply) aplicada.');
    }

    const v54Path = path.join(__dirname, '..', 'sql', 'migration-v54-perito.sql');
    if (fs.existsSync(v54Path)) {
      const v54 = fs.readFileSync(v54Path, 'utf8');
      const conn54 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v54.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn54.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn54.end();
      console.log('Migración v54 (perito) aplicada.');
    }

    const v55Path = path.join(__dirname, '..', 'sql', 'migration-v55-support.sql');
    if (fs.existsSync(v55Path)) {
      const v55 = fs.readFileSync(v55Path, 'utf8');
      const conn55 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v55.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn55.query(stmt); } catch (e) {
          if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn55.end();
      console.log('Migración v55 (support chat) aplicada.');
    }

    const v56Path = path.join(__dirname, '..', 'sql', 'migration-v56-consultorias-title.sql');
    if (fs.existsSync(v56Path)) {
      const v56 = fs.readFileSync(v56Path, 'utf8');
      const conn56 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v56.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn56.query(stmt); } catch (e) {
          if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn56.end();
      console.log('Migración v56 (consultorias title) aplicada.');
    }

    const v57Path = path.join(__dirname, '..', 'sql', 'migration-v57-knowledge.sql');
    if (fs.existsSync(v57Path)) {
      const v57 = fs.readFileSync(v57Path, 'utf8');
      const conn57 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v57.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn57.query(stmt); } catch (e) {
          if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn57.end();
      console.log('Migración v57 (knowledge feed) aplicada.');
    }

    const v58Path = path.join(__dirname, '..', 'sql', 'migration-v58-push-campaigns.sql');
    if (fs.existsSync(v58Path)) {
      const v58 = fs.readFileSync(v58Path, 'utf8');
      const conn58 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v58.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn58.query(stmt); } catch (e) {
          if (!['ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn58.end();
      console.log('Migración v58 (push campaigns) aplicada.');
    }

    const v59Path = path.join(__dirname, '..', 'sql', 'migration-v59-stripe-price-gestor.sql');
    if (fs.existsSync(v59Path)) {
      const v59 = fs.readFileSync(v59Path, 'utf8');
      const conn59 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v59.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn59.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn59.end();
      console.log('Migración v59 (stripe price gestor) aplicada.');
    }

    const v60Path = path.join(__dirname, '..', 'sql', 'migration-v60-ai-training.sql');
    if (fs.existsSync(v60Path)) {
      const v60 = fs.readFileSync(v60Path, 'utf8');
      const conn60 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v60.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn60.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn60.end();
      console.log('Migración v60 (ai training) aplicada.');
    }

    const v61Path = path.join(__dirname, '..', 'sql', 'migration-v61-service-image.sql');
    if (fs.existsSync(v61Path)) {
      const v61 = fs.readFileSync(v61Path, 'utf8');
      const conn61 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v61.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn61.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn61.end();
      console.log('Migración v61 (service image) aplicada.');
    }

    const v62Path = path.join(__dirname, '..', 'sql', 'migration-v62-staff-chat.sql');
    if (fs.existsSync(v62Path)) {
      const v62 = fs.readFileSync(v62Path, 'utf8');
      const conn62 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v62.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn62.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn62.end();
      console.log('Migración v62 (staff chat channel) aplicada.');
    }

    const v63Path = path.join(__dirname, '..', 'sql', 'migration-v63-profile-type.sql');
    if (fs.existsSync(v63Path)) {
      const v63 = fs.readFileSync(v63Path, 'utf8');
      const conn63 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v63.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn63.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME'].includes(e.code)) throw e;
        }
      }
      await conn63.end();
      console.log('Migración v63 (profile type) aplicada.');
    }

    const v64Path = path.join(__dirname, '..', 'sql', 'migration-v64-google-place-id.sql');
    if (fs.existsSync(v64Path)) {
      const v64 = fs.readFileSync(v64Path, 'utf8');
      const conn64 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v64.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn64.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn64.end();
      console.log('Migración v64 (Google Place ID / reseñas) aplicada.');
    }

    const v65Path = path.join(__dirname, '..', 'sql', 'migration-v65-google-reviews-embed.sql');
    if (fs.existsSync(v65Path)) {
      const v65 = fs.readFileSync(v65Path, 'utf8');
      const conn65 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v65.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn65.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn65.end();
      console.log('Migración v65 (Google reviews embed) aplicada.');
    }

    const v66Path = path.join(__dirname, '..', 'sql', 'migration-v66-deal-vehicle.sql');
    if (fs.existsSync(v66Path)) {
      const v66 = fs.readFileSync(v66Path, 'utf8');
      const conn66 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v66.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn66.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn66.end();
      console.log('Migración v66 (deal vehicle_id) aplicada.');
    }

    const v67Path = path.join(__dirname, '..', 'sql', 'migration-v67-vehicle-verification-fields.sql');
    if (fs.existsSync(v67Path)) {
      const v67 = fs.readFileSync(v67Path, 'utf8');
      const conn67 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v67.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn67.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn67.end();
      console.log('Migración v67 (holograma / próxima verificación) aplicada.');
    }

    const v68Path = path.join(__dirname, '..', 'sql', 'migration-v68-panel-cliente-promo.sql');
    if (fs.existsSync(v68Path)) {
      const v68 = fs.readFileSync(v68Path, 'utf8');
      const conn68 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v68.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn68.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn68.end();
      console.log('Migración v68 (banner panel cliente) aplicada.');
    }

    const v69Path = path.join(__dirname, '..', 'sql', 'migration-v69-client-promo-banners.sql');
    if (fs.existsSync(v69Path)) {
      const v69 = fs.readFileSync(v69Path, 'utf8');
      const conn69 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v69.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn69.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn69.end();
      console.log('Migración v69 (multi-banner audiencia) aplicada.');
    }

    const v70Path = path.join(__dirname, '..', 'sql', 'migration-v70-legal-and-presence.sql');
    if (fs.existsSync(v70Path)) {
      const v70 = fs.readFileSync(v70Path, 'utf8');
      const conn70 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v70.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn70.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn70.end();
      console.log('Migración v70 (términos y last_seen) aplicada.');
    }

    const v71Path = path.join(__dirname, '..', 'sql', 'migration-v71-service-is-public.sql');
    if (fs.existsSync(v71Path)) {
      const v71 = fs.readFileSync(v71Path, 'utf8');
      const conn71 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v71.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn71.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn71.end();
      console.log('Migración v71 (servicio is_public) aplicada.');
    }

    const v72Path = path.join(__dirname, '..', 'sql', 'migration-v72-contact-perito.sql');
    if (fs.existsSync(v72Path)) {
      const v72 = fs.readFileSync(v72Path, 'utf8');
      const conn72 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v72.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn72.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn72.end();
      console.log('Migración v72 (perito en contacto) aplicada.');
    }

    const v73Path = path.join(__dirname, '..', 'sql', 'migration-v73-perito-service-cost.sql');
    if (fs.existsSync(v73Path)) {
      const v73 = fs.readFileSync(v73Path, 'utf8');
      const conn73 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v73.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn73.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn73.end();
      console.log('Migración v73 (costo servicio perito) aplicada.');
    }

    const v74Path = path.join(__dirname, '..', 'sql', 'migration-v74-perito-service-receipt.sql');
    if (fs.existsSync(v74Path)) {
      const v74 = fs.readFileSync(v74Path, 'utf8');
      const conn74 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v74.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn74.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn74.end();
      console.log('Migración v74 (comprobante pago perito) aplicada.');
    }

    const v75Path = path.join(__dirname, '..', 'sql', 'migration-v75-mp-pending-checkouts.sql');
    if (fs.existsSync(v75Path)) {
      const v75 = fs.readFileSync(v75Path, 'utf8');
      const conn75 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v75.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn75.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn75.end();
      console.log('Migración v75 (MP pending checkouts) aplicada.');
    }

    const v76Path = path.join(__dirname, '..', 'sql', 'migration-v76-magic-login.sql');
    if (fs.existsSync(v76Path)) {
      const v76 = fs.readFileSync(v76Path, 'utf8');
      const conn76 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v76.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn76.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn76.end();
      console.log('Migración v76 (magic login) aplicada.');
    }

    const v77Path = path.join(__dirname, '..', 'sql', 'migration-v77-mp-payment-security.sql');
    if (fs.existsSync(v77Path)) {
      const v77 = fs.readFileSync(v77Path, 'utf8');
      const conn77 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v77.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn77.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn77.end();
      console.log('Migración v77 (MP payment security) aplicada.');
    }

    const v78Path = path.join(__dirname, '..', 'sql', 'migration-v78-circulation-card-name.sql');
    if (fs.existsSync(v78Path)) {
      const v78 = fs.readFileSync(v78Path, 'utf8');
      const conn78 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v78.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn78.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn78.end();
      console.log('Migración v78 (tarjeta de circulación a nombre de) aplicada.');
    }

    const v79Path = path.join(__dirname, '..', 'sql', 'migration-v79-registration-source.sql');
    if (fs.existsSync(v79Path)) {
      const v79 = fs.readFileSync(v79Path, 'utf8');
      const conn79 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v79.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn79.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn79.end();
      console.log('Migración v79 (registration_source) aplicada.');
    }

    const v80Path = path.join(__dirname, '..', 'sql', 'migration-v80-persona-moral.sql');
    if (fs.existsSync(v80Path)) {
      const v80 = fs.readFileSync(v80Path, 'utf8');
      const conn80 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v80.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn80.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn80.end();
      console.log('Migración v80 (persona moral / flotilla) aplicada.');
    }

    const v81Path = path.join(__dirname, '..', 'sql', 'migration-v81-deal-gestor-service-id.sql');
    if (fs.existsSync(v81Path)) {
      const v81 = fs.readFileSync(v81Path, 'utf8');
      const conn81 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v81.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn81.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn81.end();
      console.log('Migración v81 (crm_deals.gestor_service_id) aplicada.');
    }

    const v82Path = path.join(__dirname, '..', 'sql', 'migration-v82-vehicle-type.sql');
    if (fs.existsSync(v82Path)) {
      const v82 = fs.readFileSync(v82Path, 'utf8');
      const conn82 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v82.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn82.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn82.end();
      console.log('Migración v82 (contact_vehicles.vehicle_type) aplicada.');
    }

    const v83Path = path.join(__dirname, '..', 'sql', 'migration-v83-perito-service-paid-at.sql');
    if (fs.existsSync(v83Path)) {
      const v83 = fs.readFileSync(v83Path, 'utf8');
      const conn83 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v83.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn83.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn83.end();
      console.log('Migración v83 (crm_deals.perito_service_paid_at) aplicada.');
    }

    const v84Path = path.join(__dirname, '..', 'sql', 'migration-v84-vehicle-catalog.sql');
    if (fs.existsSync(v84Path)) {
      const v84 = fs.readFileSync(v84Path, 'utf8');
      const conn84 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v84.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn84.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn84.end();
      console.log('Migración v84 (vehicle_catalog_entries) aplicada.');
    }

    const v85Path = path.join(__dirname, '..', 'sql', 'migration-v85-quote-service-image.sql');
    if (fs.existsSync(v85Path)) {
      const v85 = fs.readFileSync(v85Path, 'utf8');
      const conn85 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v85.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn85.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn85.end();
      console.log('Migración v85 (crm_quotes.service_image_url) aplicada.');
    }

    const v86Path = path.join(__dirname, '..', 'sql', 'migration-v86-circulation-settings.sql');
    if (fs.existsSync(v86Path)) {
      const v86 = fs.readFileSync(v86Path, 'utf8');
      const conn86 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v86.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn86.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn86.end();
      console.log('Migración v86 (users.circulation_settings) aplicada.');
    }

    const v87Path = path.join(__dirname, '..', 'sql', 'migration-v87-deal-procedure-meta.sql');
    if (fs.existsSync(v87Path)) {
      const v87 = fs.readFileSync(v87Path, 'utf8');
      const conn87 = await mysql.createConnection({
        host: process.env.DB_HOST || 'db',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || 'root',
        database: process.env.DB_NAME || 'tramites_vehiculares',
        multipleStatements: true,
      });
      for (const stmt of v87.split(';').map(s => s.trim()).filter(Boolean)) {
        try { await conn87.query(stmt); } catch (e) {
          if (!['ER_DUP_FIELDNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_KEYNAME', 'ER_DUP_ENTRY'].includes(e.code)) throw e;
        }
      }
      await conn87.end();
      console.log('Migración v87 (crm_deals.procedure_state / procedure_holder_name) aplicada.');
    }

    console.log('Todas las migraciones completadas.');
  process.exit(0);
}

migrate().catch(err => {
  console.error('Error en migración:', err.message);
  process.exit(1);
});
