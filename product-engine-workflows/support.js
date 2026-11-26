'use strict';

const PRODUCT_KEY = 'support';
const TICKET_TYPE = 'support_ticket';
const MESSAGE_TYPE = 'support_message';
const KEY = /^[A-Za-z0-9_-]{8,120}$/;
const CATEGORIES = new Set(['account','technical','billing','order','other']);
const OPEN_STATUSES = ['open','waiting_for_staff','answered','escalated'];

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + ' is invalid.');
  }
  return value.trim();
}
function requireKey(value) {
  if (!KEY.test(String(value || ''))) throw new TypeError('A valid idempotency key is required.');
  return String(value);
}
function createSupportWorkflow({ records, authorizeStaff = null }) {
  if (!records || ['create','findByIdempotencyKey','get','list','transition'].some(k => typeof records[k] !== 'function')) {
    throw new TypeError('The shared product-engine records repository is required.');
  }
  async function getTicket(context, id) {
    if (!/^\d+$/.test(String(id || ''))) throw new TypeError('A valid support ticket ID is required.');
    const ticket = await records.get({ context, productKey: PRODUCT_KEY, recordId: String(id) });
    if (!ticket || ticket.record_type !== TICKET_TYPE) throw new Error('Support ticket was not found in this project.');
    return ticket;
  }
  async function addMessage({ context, ticket, body, idempotencyKey, senderType }) {
    const payload = { ticketId: String(ticket.id), senderType, body };
    const existing = await records.findByIdempotencyKey({ context, productKey: PRODUCT_KEY,
      recordType: MESSAGE_TYPE, idempotencyKey, payload });
    if (existing) return { created: false, message: existing };
    const created = await records.create({ context, productKey: PRODUCT_KEY, recordType: MESSAGE_TYPE,
      status: 'recorded', idempotencyKey, payload, result: {} });
    return { created: created.created, message: created.record };
  }
  async function move(context, ticket, from, to, result) {
    // A repeated reply/escalation may leave the ticket in the same state.
    // The message record is the durable write; do not emit a forbidden status self-transition.
    if (ticket.status === to) return ticket;
    return records.transition({ context, productKey: PRODUCT_KEY, recordId: String(ticket.id),
      fromStatuses: from, toStatus: to, result });
  }
  async function handle({ action, payload = {}, context }) {
    if (!context || !context.tenant || !context.project) throw new TypeError('Verified project and tenant context is required.');
    if (action === 'open_ticket') {
      const subject = text(String(payload.subject || ''), 'Ticket subject', 160);
      const body = text(String(payload.message || ''), 'Initial message', 4000);
      const category = text(String(payload.category || 'other'), 'Ticket category', 32);
      if (!CATEGORIES.has(category)) throw new TypeError('Unsupported support ticket category.');
      const idempotencyKey = requireKey(payload.idempotencyKey);
      const ticketPayload = { subject, category };
      const existing = await records.findByIdempotencyKey({ context, productKey: PRODUCT_KEY,
        recordType: TICKET_TYPE, idempotencyKey, payload: ticketPayload });
      if (existing) {
        // The initial message is part of the original open-ticket request.
        // Re-check it on replay so a reused ticket key cannot silently accept
        // a different initial message body.
        await addMessage({ context, ticket: existing, body, senderType: 'customer',
          idempotencyKey: 'ticket_' + existing.id + '_initial' });
        const ticket = existing.status === 'message_write_failed'
          ? await move(context, existing, ['message_write_failed'], 'open',
            { ...(existing.result || {}), messageCount: 1 })
          : existing;
        return { created: false, ticket };
      }
      const created = await records.create({ context, productKey: PRODUCT_KEY, recordType: TICKET_TYPE,
        status: 'open', idempotencyKey, payload: ticketPayload, result: { messageCount: 0 } });
      if (!created.created) {
        // A concurrent request may win the unique-key insert after the lookup
        // above. Validate its initial message exactly as for an ordinary replay.
        await addMessage({ context, ticket: created.record, body, senderType: 'customer',
          idempotencyKey: 'ticket_' + created.record.id + '_initial' });
        const ticket = created.record.status === 'message_write_failed'
          ? await move(context, created.record, ['message_write_failed'], 'open',
            { ...(created.record.result || {}), messageCount: 1 })
          : created.record;
        return { created: false, ticket };
      }
      try {
        await addMessage({ context, ticket: created.record, body, senderType: 'customer',
          idempotencyKey: 'ticket_' + created.record.id + '_initial' });
      } catch (error) {
        try { await move(context, created.record, ['open'], 'message_write_failed', { messageWriteFailed: true }); } catch (_) {}
        throw error;
      }
      return { created: true, ticket: created.record };
    }
    if (action === 'recover_initial_message') {
      const ticket = await getTicket(context, payload.ticketId);
      if (ticket.status !== 'message_write_failed') throw new Error('Only tickets with a failed initial message can be recovered.');
      const body = text(String(payload.message || ''), 'Initial message', 4000);
      const message = await addMessage({ context, ticket, body, senderType: 'customer',
        idempotencyKey: 'ticket_' + ticket.id + '_initial' });
      return { ...message, ticket: await move(context, ticket, ['message_write_failed'], 'open', { messageCount: 1 }) };
    }
    if (action === 'list_tickets') {
      const status = payload.status == null ? null : text(String(payload.status), 'Ticket status', 40);
      if (status !== null && ![...OPEN_STATUSES,'closed'].includes(status)) throw new TypeError('Unsupported ticket status.');
      const tickets = await records.list({ context, productKey: PRODUCT_KEY,
        recordType: TICKET_TYPE, status, limit: payload.limit == null ? 20 : Number(payload.limit) });
      return tickets;
    }
    if (action === 'get_ticket') {
      const ticket = await getTicket(context, payload.ticketId);
      const messages = await records.list({ context, productKey: PRODUCT_KEY, recordType: MESSAGE_TYPE,
        payloadFilter: { ticketId: String(ticket.id) }, limit: 50 });
      return { ticket, messages: messages.reverse() };
    }
    if (action === 'reply') {
      const ticket = await getTicket(context, payload.ticketId);
      if (!OPEN_STATUSES.includes(ticket.status)) throw new Error('This ticket is not accepting replies.');
      const body = text(String(payload.message || ''), 'Reply message', 4000);
      const idempotencyKey = requireKey(payload.idempotencyKey);
      const message = await addMessage({ context, ticket, body, idempotencyKey, senderType: 'customer' });
      if (message.created) await move(context, ticket, OPEN_STATUSES, 'open', {
        ...(ticket.result || {}), lastMessageAt: new Date().toISOString()
      });
      return { ...message, ticketId: String(ticket.id) };
    }
    if (action === 'escalate') {
      const ticket = await getTicket(context, payload.ticketId);
      if (!OPEN_STATUSES.includes(ticket.status)) throw new Error('Only an active ticket can be escalated.');
      const reason = payload.reason == null ? 'customer_requested' : text(String(payload.reason), 'Escalation reason', 240);
      return move(context, ticket, OPEN_STATUSES, 'escalated', { ...(ticket.result || {}), escalationReason: reason });
    }
    if (action === 'close_ticket') {
      if (payload.confirmed !== true) throw new Error('Explicit customer confirmation is required to close a ticket.');
      const ticket = await getTicket(context, payload.ticketId);
      return move(context, ticket, OPEN_STATUSES, 'closed', { ...(ticket.result || {}), closedBy: 'customer' });
    }
    if (action === 'staff_reply') {
      if (typeof authorizeStaff !== 'function' || await authorizeStaff(context) !== true) {
        throw new Error('Verified support staff authorization is required.');
      }
      const ticket = await getTicket(context, payload.ticketId);
      if (!OPEN_STATUSES.includes(ticket.status)) throw new Error('This ticket is not accepting staff replies.');
      const body = text(String(payload.message || ''), 'Staff reply', 4000);
      const idempotencyKey = requireKey(payload.idempotencyKey);
      const message = await addMessage({ context, ticket, body, idempotencyKey, senderType: 'staff' });
      if (message.created) await move(context, ticket, OPEN_STATUSES, 'answered', {
        ...(ticket.result || {}), lastMessageAt: new Date().toISOString()
      });
      return { ...message, ticketId: String(ticket.id) };
    }
    throw new Error('Unsupported support action.');
  }
  return Object.freeze({ handle });
}
module.exports = { createSupportWorkflow };
