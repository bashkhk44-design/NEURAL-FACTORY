'use strict';

const RIGHTS_BASES = Object.freeze(['owned', 'licensed', 'customer_authorized']);
const MEDIA_KINDS = Object.freeze(['movie', 'series', 'music', 'book', 'other']);
const ACCESS_TYPES = Object.freeze(['free', 'paid']);

function tenantOf(context) {
  const projectId = String(context?.project?.id || '');
  const clientId = String(context?.tenant?.clientId || '');
  const telegramUserId = String(context?.tenant?.telegramUserId || '');
  if (!/^\d+$/.test(projectId) || !/^\d+$/.test(clientId) || !/^\d+$/.test(telegramUserId)) {
    throw new TypeError('Verified media project and tenant context is required.');
  }
  return { projectId, clientId, telegramUserId };
}

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}

function normalizeTerritories(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 250) {
    throw new TypeError('Media rights must list at least one allowed territory.');
  }
  const territories = [...new Set(value.map(item => String(item).toUpperCase()))];
  if (territories.length !== value.length || territories.some(item => !/^[A-Z]{2}$/.test(item))) {
    throw new TypeError('Media territories must be unique ISO alpha-2 country codes.');
  }
  return territories.sort();
}

function secureHttpsUrl(value) {
  const raw = text(String(value || ''), 'Media access URL', 2000);
  let url;
  try { url = new URL(raw); } catch { throw new TypeError('Media access URL is invalid.'); }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new TypeError('Media access URLs must use HTTPS and contain no embedded credentials.');
  }
  return url.toString();
}

function createMediaCatalog({ pool, authorizeOwner = null, clock = () => Date.now() } = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL pool with query/connect is required for media catalog.');
  }
  if (typeof clock !== 'function') throw new TypeError('A media catalog clock is required.');

  async function assertOwner(context) {
    const tenant = tenantOf(context);
    const actorTelegramUserId = String(context?.actor?.telegramUserId || '');
    if (!/^\d+$/.test(actorTelegramUserId) || typeof authorizeOwner !== 'function' ||
        await authorizeOwner({ context, actorTelegramUserId, projectId: tenant.projectId }) !== true) {
      throw new Error('Media catalog administration requires verified owner authorization.');
    }
    const result = await pool.query(`
      SELECT p.id FROM client_projects p
      JOIN clients c ON c.id = p.client_id
      WHERE p.id = $1 AND p.client_id = $2 AND c.telegram_user_id = $3
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, tenant.telegramUserId]);
    if (result.rowCount !== 1) throw new Error('Media project ownership could not be verified.');
    return tenant;
  }

  async function createSource({
    context, sourceId, name, rightsBasis, rightsReference,
    allowedTerritories, validFrom = null, validUntil = null
  } = {}) {
    const tenant = await assertOwner(context);
    const code = text(String(sourceId || ''), 'Media source ID', 100);
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(code)) throw new TypeError('Media source ID is invalid.');
    if (!RIGHTS_BASES.includes(rightsBasis)) throw new TypeError('Media rights basis is unsupported.');
    const reference = text(String(rightsReference || ''), 'Media rights reference', 240);
    const territories = normalizeTerritories(allowedTerritories);
    const start = validFrom == null ? new Date(clock() - 1000).toISOString() : new Date(validFrom).toISOString();
    const end = validUntil == null ? null : new Date(validUntil).toISOString();
    if (!Number.isFinite(Date.parse(start)) || (end !== null && (!Number.isFinite(Date.parse(end)) || Date.parse(end) <= clock()))) {
      throw new TypeError('Media rights validity window is invalid or expired.');
    }
    const result = await pool.query(`
      INSERT INTO media_sources (
        project_id, client_id, source_code, name, status,
        rights_basis, rights_reference, allowed_territories, valid_from, valid_until
      ) VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7::text[], $8, $9)
      ON CONFLICT (project_id, source_code) DO UPDATE
        SET name = EXCLUDED.name, status = 'pending',
            rights_basis = EXCLUDED.rights_basis,
            rights_reference = EXCLUDED.rights_reference,
            allowed_territories = EXCLUDED.allowed_territories,
            valid_from = EXCLUDED.valid_from, valid_until = EXCLUDED.valid_until,
            updated_at = NOW()
      RETURNING source_code AS "sourceId", name, status,
        rights_basis AS "rightsBasis", rights_reference AS "rightsReference",
        allowed_territories AS "allowedTerritories",
        valid_from AS "validFrom", valid_until AS "validUntil"
    `, [tenant.projectId, tenant.clientId, code,
      text(String(name || ''), 'Media source name', 160),
      rightsBasis, reference, territories, start, end]);
    return result.rows[0];
  }

  async function approveSource({ context, sourceId } = {}) {
    const tenant = await assertOwner(context);
    const code = text(String(sourceId || ''), 'Media source ID', 100);
    const result = await pool.query(`
      UPDATE media_sources
      SET status = 'approved', updated_at = NOW()
      WHERE project_id = $1 AND client_id = $2 AND source_code = $3
        AND rights_reference IS NOT NULL AND length(btrim(rights_reference)) > 0
        AND cardinality(allowed_territories) > 0
        AND (valid_from IS NULL OR valid_from <= $4)
        AND (valid_until IS NULL OR valid_until > $4)
      RETURNING source_code AS "sourceId", name, status,
        rights_basis AS "rightsBasis", rights_reference AS "rightsReference",
        allowed_territories AS "allowedTerritories",
        valid_from AS "validFrom", valid_until AS "validUntil"
    `, [tenant.projectId, tenant.clientId, code, new Date(clock()).toISOString()]);
    if (result.rowCount !== 1) throw new Error('Media source cannot be approved without current, complete rights evidence.');
    return result.rows[0];
  }

  async function createAsset({
    context, itemId, sourceId, title, kind = 'other',
    summary = '', accessType = 'free', accessUrl, expiresAt
  } = {}) {
    const tenant = await assertOwner(context);
    const itemCode = text(String(itemId || ''), 'Media item ID', 100);
    const sourceCode = text(String(sourceId || ''), 'Media source ID', 100);
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(itemCode) ||
        !/^[A-Za-z0-9_-]{1,100}$/.test(sourceCode) ||
        !MEDIA_KINDS.includes(kind) || !ACCESS_TYPES.includes(accessType)) {
      throw new TypeError('Media asset identifiers, kind, or access type are invalid.');
    }
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry) || expiry <= clock()) throw new TypeError('Media asset access expiry must be in the future.');
    const url = secureHttpsUrl(accessUrl);
    const result = await pool.query(`
      INSERT INTO media_assets (
        project_id, client_id, source_code, item_code, title, kind,
        summary, access_type, access_url, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (project_id, item_code) DO UPDATE
        SET source_code = EXCLUDED.source_code, title = EXCLUDED.title,
            kind = EXCLUDED.kind, summary = EXCLUDED.summary,
            access_type = EXCLUDED.access_type, access_url = EXCLUDED.access_url,
            expires_at = EXCLUDED.expires_at, is_active = TRUE, updated_at = NOW()
      RETURNING item_code AS "itemId", source_code AS "sourceId", title,
        kind, summary, access_type AS "accessType", expires_at AS "expiresAt"
    `, [tenant.projectId, tenant.clientId, sourceCode, itemCode,
      text(String(title || ''), 'Media title', 180), kind,
      summary == null || summary === '' ? '' : text(String(summary), 'Media summary', 1000),
      accessType, url, new Date(expiry).toISOString()]);
    return result.rows[0];
  }

  async function searchCatalog({ context, query = '', territory, limit = 50 } = {}) {
    const tenant = tenantOf(context);
    const country = String(territory || '').toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) throw new TypeError('A valid ISO alpha-2 territory is required.');
    const needle = String(query || '').trim().slice(0, 120);
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(50, limit)) : 50;
    const result = await pool.query(`
      SELECT a.item_code AS "itemId", a.title, a.kind, a.summary,
        a.source_code AS "sourceId", a.access_type AS "accessType",
        s.name AS "sourceName", s.status AS "sourceStatus",
        s.rights_basis AS "rightsBasis", s.rights_reference AS "rightsReference",
        s.allowed_territories AS "allowedTerritories",
        s.valid_from AS "validFrom", s.valid_until AS "validUntil"
      FROM media_assets a
      JOIN media_sources s
        ON s.project_id = a.project_id AND s.client_id = a.client_id
        AND s.source_code = a.source_code
      JOIN clients c ON c.id = a.client_id AND c.telegram_user_id = $3
      WHERE a.project_id = $1 AND a.client_id = $2
        AND a.is_active = TRUE AND a.expires_at > $4
        AND s.status = 'approved' AND s.rights_basis = ANY($5::text[])
        AND $6 = ANY(s.allowed_territories)
        AND (s.valid_from IS NULL OR s.valid_from <= $4)
        AND (s.valid_until IS NULL OR s.valid_until > $4)
        AND ($7::text = '' OR a.title ILIKE $8 OR a.summary ILIKE $8)
      ORDER BY a.title ASC, a.item_code ASC
      LIMIT $9
    `, [tenant.projectId, tenant.clientId, tenant.telegramUserId,
      new Date(clock()).toISOString(), RIGHTS_BASES, country, needle,
      '%' + needle.replace(/[\\%_]/g, '\\$&') + '%', boundedLimit]);
    return result.rows.map(row => ({
      itemId: row.itemId, title: row.title, kind: row.kind, summary: row.summary,
      sourceId: row.sourceId, accessType: row.accessType,
      source: {
        sourceId: row.sourceId, name: row.sourceName, status: row.sourceStatus,
        rightsBasis: row.rightsBasis, rightsReference: row.rightsReference,
        allowedTerritories: row.allowedTerritories,
        validFrom: row.validFrom, validUntil: row.validUntil
      }
    }));
  }

  async function getCatalogItem({ context, itemId, territory } = {}) {
    const tenant = tenantOf(context);
    const country = String(territory || '').toUpperCase();
    const code = text(String(itemId || ''), 'Media item ID', 100);
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(code) || !/^[A-Z]{2}$/.test(country)) {
      throw new TypeError('A valid media item ID and territory are required.');
    }
    const result = await pool.query(`
      SELECT a.item_code AS "itemId", a.title, a.kind, a.summary,
        a.source_code AS "sourceId", a.access_type AS "accessType",
        s.name AS "sourceName", s.status AS "sourceStatus",
        s.rights_basis AS "rightsBasis", s.rights_reference AS "rightsReference",
        s.allowed_territories AS "allowedTerritories",
        s.valid_from AS "validFrom", s.valid_until AS "validUntil"
      FROM media_assets a
      JOIN media_sources s
        ON s.project_id = a.project_id AND s.client_id = a.client_id
        AND s.source_code = a.source_code
      JOIN clients c ON c.id = a.client_id AND c.telegram_user_id = $3
      WHERE a.project_id = $1 AND a.client_id = $2
        AND a.item_code = $4
        AND a.is_active = TRUE AND a.expires_at > $5
        AND s.status = 'approved' AND s.rights_basis = ANY($6::text[])
        AND $7 = ANY(s.allowed_territories)
        AND (s.valid_from IS NULL OR s.valid_from <= $5)
        AND (s.valid_until IS NULL OR s.valid_until > $5)
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, tenant.telegramUserId, code,
      new Date(clock()).toISOString(), RIGHTS_BASES, country]);
    if (result.rowCount !== 1) {
      throw new Error('Media item is unavailable under current approved territorial rights.');
    }
    const row = result.rows[0];
    return {
      itemId: row.itemId, title: row.title, kind: row.kind, summary: row.summary,
      sourceId: row.sourceId, sourceName: row.sourceName, accessType: row.accessType,
      source: {
        sourceId: row.sourceId, name: row.sourceName, status: row.sourceStatus,
        rightsBasis: row.rightsBasis, rightsReference: row.rightsReference,
        allowedTerritories: row.allowedTerritories,
        validFrom: row.validFrom, validUntil: row.validUntil
      }
    };
  }

  async function resolveAuthorizedAsset({ context, itemId, sourceId, territory } = {}) {
    const tenant = tenantOf(context);
    const country = String(territory || '').toUpperCase();
    const result = await pool.query(`
      SELECT a.item_code AS "itemId", a.source_code AS "sourceId",
        a.access_url AS "accessUrl", a.expires_at AS "expiresAt",
        a.access_type AS "accessType",
        s.name AS "sourceName", s.status AS "sourceStatus",
        s.rights_basis AS "rightsBasis", s.rights_reference AS "rightsReference",
        s.allowed_territories AS "allowedTerritories",
        s.valid_from AS "validFrom", s.valid_until AS "validUntil"
      FROM media_assets a
      JOIN media_sources s
        ON s.project_id = a.project_id AND s.client_id = a.client_id
        AND s.source_code = a.source_code
      JOIN clients c ON c.id = a.client_id AND c.telegram_user_id = $3
      WHERE a.project_id = $1 AND a.client_id = $2
        AND a.item_code = $4 AND a.source_code = $5
        AND a.is_active = TRUE AND a.expires_at > $6
        AND s.status = 'approved' AND s.rights_basis = ANY($7::text[])
        AND $8 = ANY(s.allowed_territories)
        AND (s.valid_from IS NULL OR s.valid_from <= $6)
        AND (s.valid_until IS NULL OR s.valid_until > $6)
      LIMIT 1
    `, [tenant.projectId, tenant.clientId, tenant.telegramUserId,
      String(itemId || ''), String(sourceId || ''),
      new Date(clock()).toISOString(), RIGHTS_BASES, country]);
    if (result.rowCount !== 1) throw new Error('Media asset is not available under current approved territorial rights.');
    const row = result.rows[0];
    return {
      itemId: row.itemId,
      source: {
        sourceId: row.sourceId, name: row.sourceName, status: row.sourceStatus,
        rightsBasis: row.rightsBasis, rightsReference: row.rightsReference,
        allowedTerritories: row.allowedTerritories,
        validFrom: row.validFrom, validUntil: row.validUntil
      },
      accessUrl: row.accessUrl,
      expiresAt: new Date(row.expiresAt).toISOString(),
      accessType: row.accessType
    };
  }

  return Object.freeze({ createSource, approveSource, createAsset, searchCatalog, getCatalogItem, resolveAuthorizedAsset });
}

module.exports = { RIGHTS_BASES, MEDIA_KINDS, ACCESS_TYPES, createMediaCatalog };
