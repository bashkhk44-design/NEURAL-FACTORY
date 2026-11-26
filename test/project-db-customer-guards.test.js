'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

function loadProjectDbWithPool(pool) {
  const dbPath = require.resolve('../db');
  const projectDbPath = require.resolve('../project-db');
  const dependencyPaths = [
    require.resolve('../project-ai-jobs'),
    require.resolve('../project-approvals'),
    require.resolve('../project-release')
  ];
  const paths = [dbPath, projectDbPath, ...dependencyPaths];
  const previous = new Map(paths.map(path => [path, require.cache[path]]));
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { pool, encryptSecret() {}, decryptSecret() {} }
  };
  for (const path of paths.slice(1)) delete require.cache[path];
  const projectDb = require('../project-db');
  return {
    projectDb,
    restore() {
      for (const path of paths) {
        delete require.cache[path];
        if (previous.get(path)) require.cache[path] = previous.get(path);
      }
    }
  };
}

function createPool({ connectHandler, queryHandler }) {
  const queries = [];
  const client = {
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      return connectHandler ? connectHandler(String(sql), params, queries.length) : { rowCount: 0, rows: [] };
    },
    release() {}
  };
  return {
    queries,
    async connect() { return client; },
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      return queryHandler ? queryHandler(String(sql), params, queries.length) : { rowCount: 0, rows: [] };
    }
  };
}

test('customer status API rejects every status except cancellation before touching the database', async () => {
  const pool = createPool({});
  const loaded = loadProjectDbWithPool(pool);
  try {
    for (const status of ['approved', 'spec_approved', 'completed', 'collecting_requirements', 'unknown']) {
      await assert.rejects(
        loaded.projectDb.updateClientProjectStatus({
          telegramUserId: '123',
          projectId: '7',
          status
        }),
        /غير مسموح بها/
      );
    }
    assert.equal(pool.queries.length, 0);
  } finally {
    loaded.restore();
  }
});

test('customer cancellation is restricted to an owned project still collecting requirements', async () => {
  const pool = createPool({
    queryHandler: async (sql, params) => ({
      rowCount: 1,
      rows: [{ id: params[0], status: 'cancelled' }]
    })
  });
  const loaded = loadProjectDbWithPool(pool);
  try {
    const result = await loaded.projectDb.updateClientProjectStatus({
      telegramUserId: '123',
      projectId: '7',
      status: 'cancelled'
    });
    assert.equal(result.status, 'cancelled');
    const update = pool.queries[0];
    assert.match(update.sql, /c\.telegram_user_id = \$2/);
    assert.match(update.sql, /p\.status = 'collecting_requirements'/);
    assert.match(update.sql, /\$3 = 'cancelled'/);
    assert.deepEqual(update.params, ['7', '123', 'cancelled']);
  } finally {
    loaded.restore();
  }
});

test('customer cannot cancel a project after it leaves requirements collection', async () => {
  const pool = createPool({
    queryHandler: async () => ({ rowCount: 0, rows: [] })
  });
  const loaded = loadProjectDbWithPool(pool);
  try {
    await assert.rejects(
      loaded.projectDb.updateClientProjectStatus({
        telegramUserId: '123',
        projectId: '7',
        status: 'cancelled'
      }),
      /لم يعد قيد استقبال المتطلبات/
    );
  } finally {
    loaded.restore();
  }
});

test('saveProjectSpec rejects attempts to write an approved status', async () => {
  const pool = createPool({});
  const loaded = loadProjectDbWithPool(pool);
  try {
    await assert.rejects(
      loaded.projectDb.saveProjectSpec({
        telegramUserId: '123',
        projectId: '7',
        spec: { description: 'test' },
        status: 'approved'
      }),
      /draft فقط/
    );
    assert.equal(pool.queries.length, 0);
  } finally {
    loaded.restore();
  }
});

test('saveProjectSpec persists only draft status even when called without an explicit status', async () => {
  const pool = createPool({
    connectHandler: async (sql, params) => {
      if (sql.trim() === 'BEGIN' || sql.trim() === 'COMMIT') return { rowCount: 0, rows: [] };
      if (sql.includes('SELECT p.id')) return { rowCount: 1, rows: [{ id: '7' }] };
      if (sql.includes('INSERT INTO project_specs')) {
        return { rowCount: 1, rows: [{ id: '1', status: params[2] }] };
      }
      return { rowCount: 0, rows: [] };
    }
  });
  const loaded = loadProjectDbWithPool(pool);
  try {
    const result = await loaded.projectDb.saveProjectSpec({
      telegramUserId: '123',
      projectId: '7',
      spec: { description: 'draft' }
    });
    assert.equal(result.status, 'draft');
    const insert = pool.queries.find(item => item.sql.includes('INSERT INTO project_specs'));
    assert.equal(insert.params[2], 'draft');
  } finally {
    loaded.restore();
  }
});
