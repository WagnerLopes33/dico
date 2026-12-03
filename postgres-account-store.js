const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const profileColumns = `
  CASE WHEN p.account_id IS NOT NULL THEN json_strip_nulls(json_build_object(
    'regiao', p.regiao, 'servicos', p.servicos, 'whatsapp', p.whatsapp, 'sobre', p.sobre
  )) END AS perfil`;
const ratingColumns = `
  SELECT count(*)::integer AS total, avg(nota)::double precision AS media
  FROM dico_reviews WHERE target_id = a.id`;

async function saveProfile(db, id, { regiao = '', servicos = [], whatsapp = '', sobre }) {
  await db.query(`
    INSERT INTO dico_professional_profiles (account_id, regiao, servicos, whatsapp, sobre)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (account_id) DO UPDATE SET
      regiao = EXCLUDED.regiao, servicos = EXCLUDED.servicos, whatsapp = EXCLUDED.whatsapp,
      sobre = COALESCE(EXCLUDED.sobre, dico_professional_profiles.sobre)
  `, [id, regiao, servicos, whatsapp, sobre]);
}

async function insertAccount(db, account, ignoreDuplicateEmail = false) {
  const { id, nome, tipo, email, salt, hash, perfil } = account;
  const result = await db.query(`
    INSERT INTO dico_accounts (id, nome, tipo, email, salt, hash)
    VALUES ($1, $2, $3, $4, $5, $6)
    ${ignoreDuplicateEmail ? 'ON CONFLICT (email) DO NOTHING' : ''}
  `, [id, nome, tipo, email, salt, hash]);
  if (!result.rowCount) return false;
  if (perfil) await saveProfile(db, id, perfil);
  return true;
}

function insertProject(db, project, ignoreDuplicate = false) {
  const { id, obra, nome, cliente, profissional, estado } = project;
  return db.query(`
    INSERT INTO dico_projects (id, obra, nome, cliente, profissional, estado)
    VALUES ($1, $2, $3, $4, $5, $6)
    ${ignoreDuplicate ? 'ON CONFLICT (cliente, obra, profissional) DO NOTHING' : ''}
  `, [id, obra, nome, cliente, profissional, estado]);
}

function insertReview(db, { project, author, target, nota, comentario }) {
  return db.query(`
    INSERT INTO dico_reviews (project_id, author_id, target_id, nota, comentario)
    VALUES ($1, $2, $3, $4, $5)
  `, [project, author, target, nota, comentario]);
}

function insertSession(db, { hash, user, expires }) {
  return db.query('INSERT INTO dico_sessions (hash, account_id, expires_at) VALUES ($1, $2, $3)',
    [hash, user, new Date(expires)]);
}

async function importAccounts(db, data, { includeDemoHighlight = false } = {}) {
  if (!['accounts', 'projects', 'reviews', 'sessions'].every(key => Array.isArray(data?.[key]))) {
    throw Object.assign(new Error('Formato de dados inválido.'), { code: 'DICO_IMPORT_INVALID_DATA' });
  }
  for (const account of data.accounts) {
    await insertAccount(db, account);
    if (includeDemoHighlight && account.tipo === 'profissional' && Number.isFinite(account.destaqueDemoAte)) {
      await db.query('UPDATE dico_accounts SET demo_highlight_until = $2 WHERE id = $1',
        [account.id, new Date(account.destaqueDemoAte)]);
    }
  }
  for (const project of data.projects) await insertProject(db, project);
  for (const review of data.reviews) await insertReview(db, review);
  for (const session of data.sessions) await insertSession(db, session);
}

async function migrateAccounts(db, migrateLegacy) {
  const { rows: [{ legacy }] } = await db.query("SELECT to_regclass('dico_account_state') IS NOT NULL AS legacy");
  if (legacy && !migrateLegacy) {
    throw Object.assign(new Error('Execute npm run db:migrate para migrar os dados existentes.'), {
      code: 'DICO_LEGACY_MIGRATION_REQUIRED',
    });
  }

  await db.query(readFileSync(join(__dirname, 'db', '001-dico-accounts.sql'), 'utf8'));
  if (legacy) {
    // Exclude legacy writes before reading the source and keep the source as a read-only snapshot.
    await db.query('LOCK TABLE dico_account_state IN SHARE ROW EXCLUSIVE MODE');
    const { rows } = await db.query('SELECT data FROM dico_account_state WHERE id = 1');
    if (rows.length) await importAccounts(db, rows[0].data);
    await db.query(`
      CREATE FUNCTION dico_reject_legacy_writes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'dico_account_state is read-only after the relational migration';
      END;
      $$;
      CREATE TRIGGER dico_legacy_read_only
        BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON dico_account_state
        FOR EACH STATEMENT EXECUTE FUNCTION dico_reject_legacy_writes();
    `);
  }
}

async function migrateSchema(db, migrateLegacy) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('dico_account_state'))");
  await db.query('CREATE TABLE IF NOT EXISTS dico_schema_migrations (version integer PRIMARY KEY)');
  const { rows } = await db.query('SELECT version FROM dico_schema_migrations');
  const applied = new Set(rows.map(row => row.version));
  if (!applied.has(1)) {
    await migrateAccounts(db, migrateLegacy);
    await db.query('INSERT INTO dico_schema_migrations (version) VALUES (1)');
  }
  if (!applied.has(2)) {
    await db.query(readFileSync(join(__dirname, 'db', '002-dico-password-recovery.sql'), 'utf8'));
    await db.query('INSERT INTO dico_schema_migrations (version) VALUES (2)');
  }
  if (!applied.has(3)) {
    await db.query(readFileSync(join(__dirname, 'db', '003-dico-demo-highlight.sql'), 'utf8'));
    await db.query('INSERT INTO dico_schema_migrations (version) VALUES (3)');
  }
}

function postgresAccountStore(connectionString, migrationUrl, { importFile, migrateLegacy }) {
  const { Pool } = require('pg');
  function createPool(value, allowExitOnIdle = false) {
    const url = new URL(value);
    if (url.searchParams.get('sslmode') === 'require' && url.searchParams.get('uselibpqcompat') !== 'true') {
      url.searchParams.set('sslmode', 'verify-full');
    }
    return new Pool({
      connectionString: url.href, connectionTimeoutMillis: 10000, enableChannelBinding: true, allowExitOnIdle,
    });
  }
  const pool = createPool(connectionString, true);
  pool.on('error', error => console.error('Falha na conexão ociosa com o Postgres:', error.code || error.name));

  async function transaction(run, connectionPool = pool) {
    const client = await connectionPool.connect();
    let discard;
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        discard = rollbackError;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  let ready;
  async function prepareSchema() {
    const migrations = migrationUrl && migrationUrl !== connectionString ? createPool(migrationUrl) : pool;
    try {
      await transaction(async db => {
        await migrateSchema(db, migrateLegacy);
        if (!importFile) return;
        await db.query('LOCK TABLE dico_accounts IN SHARE ROW EXCLUSIVE MODE');
        const { rows: [{ occupied }] } = await db.query('SELECT EXISTS (SELECT 1 FROM dico_accounts) AS occupied');
        if (occupied) {
          throw Object.assign(new Error('O Postgres já contém registros.'), { code: 'DICO_IMPORT_TARGET_NOT_EMPTY' });
        }
        await importAccounts(db, JSON.parse(readFileSync(importFile, 'utf8')), { includeDemoHighlight: true });
      }, migrations);
      await pool.query('SELECT 1 FROM dico_accounts LIMIT 1');
    } finally {
      if (migrations !== pool) await migrations.end();
    }
  }

  function initialize() {
    ready ??= prepareSchema().catch(error => {
      ready = undefined;
      throw error;
    });
    return ready;
  }

  async function query(sql, values) {
    await initialize();
    return pool.query(sql, values);
  }

  return {
    initialize,
    close: () => pool.end(),
    async createSession(session, now, account, passwordHash) {
      await initialize();
      return transaction(async db => {
        if (account) {
          if (!await insertAccount(db, account, true)) return false;
        } else {
          const { rowCount } = await db.query('SELECT 1 FROM dico_accounts WHERE id = $1 AND hash = $2 FOR SHARE',
            [session.user, passwordHash]);
          if (!rowCount) return false;
        }
        await db.query('DELETE FROM dico_sessions WHERE expires_at <= $1', [new Date(now)]);
        await insertSession(db, session);
        return true;
      });
    },
    async findLogin(email, tipo) {
      const { rows } = await query('SELECT id, nome, tipo, salt, hash FROM dico_accounts WHERE email = $1 AND tipo = $2', [email, tipo]);
      return rows[0];
    },
    async savePasswordReset(email, { hash, expires, requestedAt }, retryBefore) {
      const { rowCount } = await query(`
        UPDATE dico_accounts
        SET reset_hash = $2, reset_expires_at = $3, reset_requested_at = $4
        WHERE email = $1 AND (reset_requested_at IS NULL OR reset_requested_at <= $5)
      `, [email, hash, new Date(expires), new Date(requestedAt), new Date(retryBefore)]);
      return rowCount > 0;
    },
    async hasPasswordReset(hash, now) {
      const { rowCount } = await query('SELECT 1 FROM dico_accounts WHERE reset_hash = $1 AND reset_expires_at > $2',
        [hash, new Date(now)]);
      return rowCount > 0;
    },
    async resetPassword(hash, credentials, now) {
      await initialize();
      return transaction(async db => {
        const { rows: [account] } = await db.query(`
          UPDATE dico_accounts SET salt = $2, hash = $3,
            reset_hash = NULL, reset_expires_at = NULL, reset_requested_at = NULL
          WHERE reset_hash = $1 AND reset_expires_at > $4
          RETURNING id, tipo
        `, [hash, credentials.salt, credentials.hash, new Date(now)]);
        if (!account) return false;
        await db.query('DELETE FROM dico_sessions WHERE account_id = $1', [account.id]);
        return account.tipo;
      });
    },
    async findSessionAccount(hash, now) {
      const { rows } = await query(`
        SELECT a.id, a.nome, a.tipo, a.email, a.demo_highlight_until AS "destaqueDemoAte", ${profileColumns}
        FROM dico_sessions s JOIN dico_accounts a ON a.id = s.account_id
        LEFT JOIN dico_professional_profiles p ON p.account_id = a.id
        WHERE s.hash = $1 AND s.expires_at > $2
      `, [hash, new Date(now)]);
      return rows[0];
    },
    async listProfessionals() {
      const { rows } = await query(`
        SELECT a.id, a.nome, a.tipo, a.email, a.demo_highlight_until AS "destaqueDemoAte", ${profileColumns},
          row_to_json(rating) AS avaliacao
        FROM dico_accounts a LEFT JOIN dico_professional_profiles p ON p.account_id = a.id
        CROSS JOIN LATERAL (${ratingColumns}) rating
        WHERE a.tipo = 'profissional' ORDER BY a.ordinal
      `);
      return rows;
    },
    async reviewsReceived(id) {
      const { rows } = await query(`
        SELECT p.nome, r.nota, r.comentario FROM dico_reviews r
        JOIN dico_projects p ON p.id = r.project_id WHERE r.target_id = $1 ORDER BY r.ordinal
      `, [id]);
      return rows;
    },
    async updateProfile(id, perfil) {
      await initialize();
      await saveProfile(pool, id, perfil);
    },
    async setDemoHighlight(id, now, expires) {
      const { rows: [account] } = await query(`
        UPDATE dico_accounts SET demo_highlight_until = CASE
          WHEN $3::timestamptz IS NOT NULL AND demo_highlight_until > $2 THEN demo_highlight_until
          ELSE $3 END
        WHERE id = $1 RETURNING demo_highlight_until
      `, [id, new Date(now), expires === null ? null : new Date(expires)]);
      return account.demo_highlight_until;
    },
    deleteSession: hash => query('DELETE FROM dico_sessions WHERE hash = $1', [hash]),
    async listProjects(id) {
      const { rows } = await query(`
        SELECT project.id, project.nome, project.estado,
          json_build_object('id', a.id, 'nome', a.nome, 'tipo', a.tipo) AS participante,
          row_to_json(rating) AS avaliacao, own_review.nota AS enviada
        FROM dico_projects project
        JOIN dico_accounts a ON a.id = CASE WHEN project.cliente = $1 THEN project.profissional ELSE project.cliente END
        LEFT JOIN dico_reviews own_review ON own_review.project_id = project.id AND own_review.author_id = $1
        CROSS JOIN LATERAL (${ratingColumns}) rating
        WHERE project.cliente = $1 OR project.profissional = $1
        ORDER BY project.ordinal
      `, [id]);
      return rows;
    },
    async isProfessional(id) {
      const { rowCount } = await query("SELECT 1 FROM dico_accounts WHERE id = $1 AND tipo = 'profissional'", [id]);
      return rowCount > 0;
    },
    async createProject(project) {
      await initialize();
      const { rowCount } = await insertProject(pool, project, true);
      return rowCount > 0;
    },
    async changeProject(id, user, update) {
      await initialize();
      return transaction(async db => {
        const { rows } = await db.query(`
          SELECT id, cliente, profissional, estado FROM dico_projects
          WHERE id = $1 AND (cliente = $2 OR profissional = $2) FOR UPDATE
        `, [id, user]);
        const project = rows[0];
        const reviewed = project && await db.query('SELECT 1 FROM dico_reviews WHERE project_id = $1 AND author_id = $2', [id, user]);
        const result = update(project, reviewed?.rowCount > 0);
        if (result.review) await insertReview(db, result.review);
        else await db.query('UPDATE dico_projects SET estado = $1 WHERE id = $2', [result.state, id]);
        return result.status;
      });
    },
  };
}

module.exports = { postgresAccountStore };
