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

function createPool({ bot, project, updated, existingProject } = {}) {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      sql = String(sql);
      queries.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('FROM telegram_bots') && sql.includes('FOR UPDATE')) {
        return bot === undefined ? { rowCount: 1, rows: [{
          id: '9', client_id: null, project_id: null, active: false,
          update_transport: 'polling'
        }] } : { rowCount: bot ? 1 : 0, rows: bot ? [bot] : [] };
      }
      if (sql.includes('SELECT client_id FROM client_projects WHERE id = $1 FOR UPDATE')) {
        const owner = existingProject === undefined ? { client_id: '3' } : existingProject;
        return { rowCount: owner ? 1 : 0, rows: owner ? [owner] : [] };
      }
      if (sql.includes('FROM client_projects p') && sql.includes('FOR UPDATE')) {
        return project === undefined ? { rowCount: 1, rows: [{ id: '7', client_id: '3' }] }
          : { rowCount: project ? 1 : 0, rows: project ? [project] : [] };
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

test('bot assignment rejects malformed ids before opening a transaction', async () => {
  const pool = createPool();
  const loaded = loadDbWithPool(pool);
  try {
    await assert.rejects(
      loaded.db.assignTelegramBotToProject({ botId: '9; DROP TABLE telegram_bots', projectId: 7 }),
      /Valid bot and approved project ids/
    );
    assert.equal(pool.queries.length, 0);
  } finally {
    loaded.restore();
  }
});

test('bot assignment requires a completely unassigned bot', async () => {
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

test('bot assignment is idempotent for the same existing project', async () => {
  const existing = { id: '9', client_id: '3', project_id: '7', active: false };
  const pool = createPool({ bot: existing });
  const loaded = loadDbWithPool(pool);
  try {
    const result = await loaded.db.assignTelegramBotToProject({ botId: 9, projectId: 7 });
    assert.equal(result.project_id, '7');
    assert.ok(pool.queries.some(q => q.sql.includes('SELECT client_id FROM client_projects WHERE id = $1 FOR UPDATE')));
    assert.ok(pool.queries.some(q => q.sql === 'COMMIT'));
    assert.equal(pool.queries.some(q => q.sql.includes('UPDATE telegram_bots')), false);
    assert.equal(pool.queries.some(q => q.sql.includes('FROM client_projects p')), false);
  } finally {
    loaded.restore();
  }
});


test('bot assignment rejects an existing project binding with a different client owner', async () => {
  const bot = { id: '9', client_id: '44', project_id: '7', active: false };
  const pool = createPool({ bot, existingProject: { client_id: '3' } });
  const loaded = loadDbWithPool(pool);
  try {
    await assert.rejects(
      loaded.db.assignTelegramBotToProject({ botId: 9, projectId: 7 }),
      /Bot and project ownership mismatch/
    );
    assert.ok(pool.queries.some(q => q.sql === 'ROLLBACK'));
    assert.equal(pool.queries.some(q => q.sql === 'COMMIT'), false);
    assert.equal(pool.queries.some(q => q.sql.includes('UPDATE telegram_bots')), false);
  } finally {
    loaded.restore();
  }
});

test('bot assignment rejects an existing project binding when the bot owner is missing', async () => {
  const bot = { id: '9', client_id: null, project_id: '7', active: false };
  const pool = createPool({ bot, existingProject: { client_id: '3' } });
  const loaded = loadDbWithPool(pool);
  try {
    await assert.rejects(
      loaded.db.assignTelegramBotToProject({ botId: 9, projectId: 7 }),
      /Bot and project ownership mismatch/
    );
    assert.ok(pool.queries.some(q => q.sql === 'ROLLBACK'));
  } finally {
    loaded.restore();
  }
});

test('bot assignment rejects an existing project binding when the project is missing', async () => {
  const bot = { id: '9', client_id: '3', project_id: '7', active: false };
  const pool = createPool({ bot, existingProject: null });
  const loaded = loadDbWithPool(pool);
  try {
    await assert.rejects(
      loaded.db.assignTelegramBotToProject({ botId: 9, projectId: 7 }),
      /Bot and project ownership mismatch/
    );
    assert.ok(pool.queries.some(q => q.sql === 'ROLLBACK'));
  } finally {
    loaded.restore();
  }
});

test('bot assignment requires an eligible approved project and commits ownership atomically', async () => {
  const pool = createPool();
  const loaded = loadDbWithPool(pool);
  try {
    const result = await loaded.db.assignTelegramBotToProject({ botId: 9, projectId: 7 });
    assert.equal(result.client_id, '3');
    assert.equal(result.project_id, '7');
    const projectCheck = pool.queries.find(q => q.sql.includes('FROM client_projects p'));
    assert.match(projectCheck.sql, /p\.status = 'spec_approved'/);
    assert.match(projectCheck.sql, /project_specs/);
    assert.match(projectCheck.sql, /project_release_candidates/);
    assert.match(projectCheck.sql, /project_deployment_authorizations/);
    const update = pool.queries.find(q => q.sql.includes('UPDATE telegram_bots'));
    assert.match(update.sql, /client_id IS NULL AND project_id IS NULL/);
    assert.ok(pool.queries.some(q => q.sql === 'COMMIT'));
  } finally {
    loaded.restore();
  }
});

test('bot assignment rolls back when the project is not eligible', async () => {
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

test('bot assignment rolls back if ownership changes before the guarded update', async () => {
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
