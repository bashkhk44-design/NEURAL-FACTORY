'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseOperationArgs,
  safeCell,
  createProductEngineManualOperationsTelegram
} = require('../product-engine-manual-operations-telegram');

function harness({ admin = true } = {}) {
  const commands = new Map();
  const replies = [];
  const calls = [];
  const transitions = [];
  const bot = {
    command(name, handler) { commands.set(name, handler); return this; }
  };
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('FROM client_projects p')) {
        return { rowCount: 1, rows: [{ project_id: '42', client_id: '9', telegram_user_id: '7001' }] };
      }
      if (sql.includes('refund_status = ' + "'pending'")) {
        return { rowCount: 1, rows: [{
          project_id: '42', project_name: 'Top-up project',
          request_id: '82', offer_id: 'credit-2', account_id: 'game-8899',
          provider_reference: 'topup-ref-82'
        }] };
      }
      if (sql.includes('FROM topup_work_items')) {
        return { rowCount: 1, rows: [{
          project_id: '42', project_name: 'Top-up project',
          request_id: '81', offer_id: 'credit-1', account_id: 'game-7788',
          amount_minor: '1000', currency: 'TRY'
        }] };
      }
      if (sql.includes('FROM manual_payment_intents')) {
        return { rowCount: 1, rows: [{
          project_id: '42', project_name: 'Payment project',
          payment_id: '91', description: 'Order payment',
          amount_minor: '2500', currency: 'TRY'
        }] };
      }
      throw new Error('Unexpected SQL in manual operations test');
    }
  };
  const service = {
    topupsCatalog: {
      async transitionTopupWorkItem(input) { transitions.push({ kind: 'topup', input }); return { status: input.status }; },
      async transitionRefund(input) { transitions.push({ kind: 'topup_refund', input }); return { status: input.status }; }
    },
    manualPaymentCatalog: {
      async transitionPayment(input) { transitions.push({ kind: 'payment', input }); return { status: input.status }; }
    }
  };
  const operations = createProductEngineManualOperationsTelegram({
    pool, service, isAdmin: async () => admin, logger: { error() {} }
  });
  operations.register(bot);
  const ctx = (match = '') => ({
    from: { id: 7001 },
    match,
    async reply(message) { replies.push(message); return message; }
  });
  return { commands, calls, transitions, replies, ctx, operations };
}

test('manual operation arguments require project, record and non-empty evidence', () => {
  assert.deepEqual(parseOperationArgs('42 81 receipt-123'), {
    projectId: '42', recordId: '81', evidence: 'receipt-123'
  });
  assert.equal(parseOperationArgs('42 0 receipt-123'), null);
  assert.equal(parseOperationArgs('42 81'), null);
  assert.equal(safeCell('a\nb\tc', 20), 'a b c');
});

test('manual operations list shows pending native top-ups and manual payments without changing them', async () => {
  const h = harness();
  await h.commands.get('manual-operations')(h.ctx());
  assert.equal(h.calls.length, 3);
  assert.match(h.replies[0], /طلبات الشحن/);
  assert.match(h.replies[0], /game-7788/);
  assert.match(h.replies[0], /طلبات استرداد الشحن/);
  assert.match(h.replies[0], /topup-refund-complete 42 82/);
  assert.match(h.replies[0], /طلبات الدفع اليدوي/);
  assert.match(h.replies[0], /payment-complete 42 91/);
  assert.equal(h.transitions.length, 0);
});

test('only the configured administrator can inspect or settle manual operations', async () => {
  const h = harness({ admin: false });
  await h.commands.get('manual-operations')(h.ctx());
  await h.commands.get('topup-complete')(h.ctx('42 81 receipt-123'));
  assert.equal(h.calls.length, 0);
  assert.equal(h.transitions.length, 0);
  assert.match(h.replies[0], /غير مصرح/);
  assert.match(h.replies[1], /غير مصرح/);
});

test('top-up completion resolves tenant from PostgreSQL and requires real evidence through catalog', async () => {
  const h = harness();
  await h.commands.get('topup-complete')(h.ctx('42 81 operator-receipt-123'));
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.transitions[0], {
    kind: 'topup',
    input: {
      context: {
        tenant: { clientId: '9', telegramUserId: '7001' },
        actor: { telegramUserId: '7001' },
        project: { id: '42' }
      },
      requestId: '81',
      status: 'fulfilled',
      evidenceReference: 'operator-receipt-123'
    }
  });
  assert.match(h.replies[0], /تم تحديث طلب الشحن/);
});


test('manual top-up refund completion requires and records a real refund reference', async () => {
  const h = harness();
  await h.commands.get('topup-refund-complete')(h.ctx('42 82 refund-receipt-82'));
  assert.equal(h.calls.length, 1);
  assert.equal(h.transitions[0].kind, 'topup_refund');
  assert.equal(h.transitions[0].input.requestId, '82');
  assert.equal(h.transitions[0].input.status, 'refunded');
  assert.equal(h.transitions[0].input.evidenceReference, 'refund-receipt-82');
  assert.match(h.replies[0], /تم تحديث استرداد الشحن/);
});

test('manual payment failure records a reason and never accepts a customer-supplied tenant context', async () => {
  const h = harness();
  await h.commands.get('payment-fail')(h.ctx('42 91 bank-transfer-not-received'));
  assert.equal(h.calls.length, 1);
  assert.equal(h.transitions[0].kind, 'payment');
  assert.equal(h.transitions[0].input.context.tenant.telegramUserId, '7001');
  assert.equal(h.transitions[0].input.context.actor.telegramUserId, '7001');
  assert.equal(h.transitions[0].input.paymentId, '91');
  assert.equal(h.transitions[0].input.status, 'failed');
  assert.equal(h.transitions[0].input.failureReason, 'bank-transfer-not-received');
  assert.match(h.replies[0], /تم تحديث الدفعة/);
});

test('malformed operation command does not query project ownership or invoke a transition', async () => {
  const h = harness();
  await h.commands.get('payment-complete')(h.ctx('42 not-an-id receipt'));
  assert.equal(h.calls.length, 0);
  assert.equal(h.transitions.length, 0);
  assert.match(h.replies[0], /الصيغة/);
});
