'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getEligibleProjectPage } = require('../eligible-projects');

function createPool({ total, rows = [] }) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      if (String(sql).startsWith('SELECT COUNT(*)')) {
        return { rowCount: 1, rows: [{ count: total }] };
      }
      return { rowCount: rows.length, rows };
    }
  };
}

test('eligible project selection paginates beyond the former 50-project ceiling', async () => {
  const rows = Array.from({ length: 5 }, (_, index) => ({
    id: String(51 + index), name: 'Project ' + (51 + index), business_type: 'store'
  }));
  const pool = createPool({ total: 57, rows });

  const page = await getEligibleProjectPage(pool, 10, 5);

  assert.equal(page.total, 57);
  assert.equal(page.page, 10);
  assert.equal(page.pageCount, 12);
  assert.equal(page.offset, 50);
  assert.deepEqual(page.rows, rows);
  assert.equal(pool.calls.length, 2);
  assert.match(pool.calls[0].sql, /project_deployment_authorizations/);
  assert.match(pool.calls[0].sql, /MAX\(latest\.version\)/);
  assert.match(pool.calls[1].sql, /ORDER BY p\.updated_at DESC, p\.id DESC/);
  assert.match(pool.calls[1].sql, /LIMIT \$1 OFFSET \$2/);
  assert.deepEqual(pool.calls[1].params, [5, 50]);
});

test('eligible project selection returns an empty first page without a row query', async () => {
  const pool = createPool({ total: 0 });

  const page = await getEligibleProjectPage(pool, 0, 5);

  assert.equal(page.total, 0);
  assert.equal(page.page, 0);
  assert.deepEqual(page.rows, []);
  assert.equal(pool.calls.length, 1);
});

test('eligible project selection clamps out-of-range pages to the final page', async () => {
  const pool = createPool({ total: 12, rows: [{ id: '12', name: 'Last project' }] });

  const page = await getEligibleProjectPage(pool, 999, 5);

  assert.equal(page.page, 2);
  assert.equal(page.pageCount, 3);
  assert.equal(page.offset, 10);
  assert.deepEqual(pool.calls[1].params, [5, 10]);
});
