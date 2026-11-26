'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

function loadDbWithPool(pool) {
  const pgPath = require.resolve('pg');
  const configPath = require.resolve('../database-config');
  const sslPath = require.resolve('../postgres-ssl');
  const dbPath = require.resolve('../db');
  const paths = [pgPath, configPath, sslPath, dbPath];
  const previous = new Map(paths.map(path => [path, require.cache[path]]));

  class MockPool {
    constructor() { return pool; }
  }
  require.cache[pgPath] = {
    id: pgPath, filename: pgPath, loaded: true,
    exports: { Pool: MockPool }
  };
  require.cache[configPath] = {
    id: configPath, filename: configPath, loaded: true,
    exports: {
      getDatabaseUrl: () => 'postgres://test.invalid/db',
      getDirectDatabaseUrl: () => 'postgres://test.invalid/db'
    }
  };
  require.cache[sslPath] = {
    id: sslPath, filename: sslPath, loaded: true,
    exports: { getPostgresSslConfig: () => false }
  };
  delete require.cache[dbPath];

  const db = require('../db');
  return {
    db,
    restore() {
      for (const path of paths) {
        delete require.cache[path];
        if (previous.get(path)) require.cache[path] = previous.get(path);
      }
    }
  };
}

function createPool({ bot, project, updated } = {}) {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      sql = String(sql);
      queries.push({ sql, params });
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('FROM telegram_bots') && sql.includes('FOR UPDATE')) {
        const value = bot === undefined
          ? { id: '9', client_id: null, project_id: null, active: false, update_transport: 'polling' }
          : bot;
        return { rowCount: value ? 1 : 0, rows: value ? [value] : [] };
      }
      if (sql.includes('FROM client_projects p') && sql.includes('FOR UPDATE')) {
        const value = project === undefined ? { id: '7', client_id: '3' } : project;
        return { rowCount: value ? 1 : 0, rows: value ? [value] : [] };
      }
      if (sql.includes('UPDATE telegram_bots')) {
        return updated === false ? { rowCount: 0, rows: [] } : {
          rowCount: 1,
          rows: [{ id: '9', name: 'Test bot', client_id: '3', project_id: '7', active: false }]
        };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {}
  };
  return {
    queries,
    async connect() { return client; },
    on() {}
  };
}

test('assignment rejects malformed identifiers before opening a transaction', async () => {
  const pool = createPool();
  const loaded = loadDbWithPool(pool);
  try {
    await assert.rejects(
      loaded.db.assignTelegramBotToProject({
        botId: '9; DROP TABLE telegram_bots',
        projectId: 7
      }),
      /Valid bot and approved project ids/
    );
    assert.equal(pool.queries.length, 0);
  } finally {
    loaded.restore();
  }
});

test('assignment rejects partial ownership and reassignment', async () => {
  for (const bot of [
    { id: '9', client_id: '3', project_id: null },
    { id: '9', client_id: null, project_id: '8' }
  ]) {
    const pool = createPool({ bot });
    const loaded = loadDbWithPool(pool);
    try {
      await assert.rejects(
        loaded.db.assignTelegramBotToProject({ botId: 9, projectId: 7 }),
        /partial ownership assignment|already assigned to another project/
      );
      assert.equal(pool.queries.some(q => q.sql.includes('UPDATE telegram_bots')), false);
      assert.ok(pool.queries.some(q => q.sql === 'ROLLBACK'));
    } finally {
      loaded.restore();
    }
  }
});

test('assignment is idempotent when bot is already linked to the same project', async () => {
  const pool = createPool({
    bot: { id: '9', client_id: '3', project_id: '7', active: false }
  });
  const loaded = loadDbWithPool(pool);
  try {
    const result = await loaded.db.assignTelegramBotToProject({ botId: 9, projectId: 7 });
    assert.equal(result.project_id, '7');
    assert.ok(pool.queries.some(q => q.sql === 'COMMIT'));
    assert.equal(pool.queries.some(q => q.sql.includes('UPDATE telegram_bots')), false);
    assert.equal(pool.queries.some(q => q.sql.includes('FROM client_projects')), false);
  } finally {
    loaded.restore();
  }
});

test('assignment requires approved specification, release and deployment authorization', async () => {
  const pool = createPool();
  const loaded = loadDbWithPool(pool);
  try {
    const result = await loaded.db.assignTelegramBotToProject({ botId: 9, projectId: 7 });
    assert.equal(result.client_id, '3');
    assert.equal(result.project_id, '7');

    const projectCheck = pool.queries.find(q => q.sql.includes('FROM client_projects p'));
    assert.ok(projectCheck.sql.includes("p.status = 'spec_approved'"));
    assert.ok(projectCheck.sql.includes('project_specs'));
    assert.ok(projectCheck.sql.includes('project_release_candidates'));
    assert.ok(projectCheck.sql.includes('project_deployment_authorizations'));

    const update = pool.queries.find(q => q.sql.includes('UPDATE telegram_bots'));
    assert.ok(update.sql.includes('client_id IS NULL AND project_id IS NULL'));
    assert.ok(pool.queries.some(q => q.sql === 'COMMIT'));
  } finally {
    loaded.restore();
  }
});

test('assignment rolls back when the project is ineligible', async () => {
  const pool = createPool({ project: null });
  const loaded = loadDbWithPool(pool);
  try {
    await assert.rejects(
      loaded.db.assignTelegramBotToProject({ botId: 9, projectId: 7 }),
      /Project is not eligible/
    );
    assert.ok(pool.queries.some(q => q.sql === 'ROLLBACK'));
    assert.equal(pool.queries.some(q => q.sql.includes('UPDATE telegram_bots')), false);
  } finally {
    loaded.restore();
  }
});

test('assignment rolls back if ownership changes before the guarded update', async () => {
  const pool = createPool({ updated: false });
  const loaded = loadDbWithPool(pool);
  try {
    await assert.rejects(
      loaded.db.assignTelegramBotToProject({ botId: 9, projectId: 7 }),
      /Bot ownership changed during assignment/
    );
    assert.ok(pool.queries.some(q => q.sql === 'ROLLBACK'));
  } finally {
    loaded.restore();
  }
});
