'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getEligibleProjectPage } = require('../project-selection-pagination');

test('eligible project selection returns bounded first page and total count', async () => {
  const calls = [];
  const pool = { async query(sql, params) {
    calls.push({ sql, params });
    if (calls.length === 1) return { rows: [{ count: 23 }] };
    return { rows: Array.from({ length: 10 }, (_, i) => ({ id: i + 1, name: 'Project ' + (i + 1) })) };
  }};
  const result = await getEligibleProjectPage(pool, 0, 10);
  assert.equal(result.pageWindow.total, 23);
  assert.equal(result.pageWindow.pageCount, 3);
  assert.equal(result.projects.length, 10);
  assert.deepEqual(calls[1].params, [10, 0]);
  assert.ok(calls[1].sql.includes('LIMIT $1 OFFSET $2'));
});

test('eligible project selection clamps out-of-range pages and offsets correctly', async () => {
  const calls = [];
  const pool = { async query(sql, params) {
    calls.push({ sql, params });
    if (calls.length === 1) return { rows: [{ count: 23 }] };
    return { rows: [{ id: 23, name: 'Last' }] };
  }};
  const result = await getEligibleProjectPage(pool, 99, 10);
  assert.equal(result.pageWindow.page, 2);
  assert.equal(result.pageWindow.offset, 20);
  assert.deepEqual(calls[1].params, [10, 20]);
});

test('eligible project selection retains latest approved spec, release and authorization filters', async () => {
  const pool = { async query(sql) {
    if (sql.startsWith('SELECT COUNT')) return { rows: [{ count: 0 }] };
    assert.ok(sql.includes('project_release_candidates'));
    assert.ok(sql.includes('project_deployment_authorizations'));
    assert.ok(sql.includes('MAX(latest.version)'));
    return { rows: [] };
  }};
  const result = await getEligibleProjectPage(pool, 0, 10);
  assert.equal(result.pageWindow.total, 0);
  assert.equal(result.projects.length, 0);
});
