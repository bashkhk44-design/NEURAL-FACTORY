'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getPageWindow } = require('../project-list-pagination');

test('project pagination returns the first page for an empty result set', () => {
  assert.deepEqual(getPageWindow(0, 0, 10), {
    page: 0, pageCount: 1, pageSize: 10, offset: 0, total: 0
  });
});

test('project pagination calculates offsets and final partial pages', () => {
  assert.deepEqual(getPageWindow(23, 1, 10), {
    page: 1, pageCount: 3, pageSize: 10, offset: 10, total: 23
  });
  assert.deepEqual(getPageWindow(23, 2, 10), {
    page: 2, pageCount: 3, pageSize: 10, offset: 20, total: 23
  });
});

test('project pagination clamps negative and out-of-range pages', () => {
  assert.equal(getPageWindow(23, -5, 10).page, 0);
  assert.equal(getPageWindow(23, 999, 10).page, 2);
});

test('project pagination safely normalizes invalid page values and page sizes', () => {
  assert.equal(getPageWindow(15, 'not-a-page', 0).page, 0);
  assert.equal(getPageWindow(15, 'not-a-page', 0).pageSize, 10);
});
