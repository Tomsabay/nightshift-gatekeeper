export function calculateInvoiceTotal(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('Items must be a non-empty array');
  }

  const { discountPercent = 0, taxRate = 0 } = options;

  if (typeof discountPercent !== 'number' || discountPercent < 0 || discountPercent > 50) {
    throw new Error('discountPercent must be between 0 and 50');
  }

  if (typeof taxRate !== 'number' || taxRate < 0 || taxRate > 0.3) {
    throw new Error('taxRate must be between 0 and 0.3');
  }

  let subtotalCents = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      throw new Error('Invalid item object');
    }
    const { unitPriceCents, quantity } = item;

    if (!Number.isInteger(unitPriceCents) || unitPriceCents < 0) {
      throw new Error('unitPriceCents must be a non-negative integer');
    }
    if (!Number.isInteger(quantity) || quantity < 0) {
      throw new Error('quantity must be a non-negative integer');
    }

    subtotalCents += unitPriceCents * quantity;
  }

  const discountCents = Math.round(subtotalCents * (discountPercent / 100));
  const discountedSubtotal = subtotalCents - discountCents;
  const taxCents = Math.round(discountedSubtotal * taxRate);
  const totalCents = discountedSubtotal + taxCents;

  return {
    subtotalCents,
    discountCents,
    taxCents,
    totalCents,
  };
}

import crypto from 'node:crypto';

export function computeIdempotencyKey(tenantId, orderId, totalCents) {
  if (typeof tenantId !== 'string' || !tenantId.trim()) {
    throw new Error('tenantId must be a non-empty string');
  }
  if (typeof orderId !== 'string' || !orderId.trim()) {
    throw new Error('orderId must be a non-empty string');
  }
  if (!Number.isInteger(totalCents) || totalCents < 0) {
    throw new Error('totalCents must be a non-negative integer');
  }

  const data = `${tenantId}:${orderId}:${totalCents}`;
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function applyCreditNote(invoiceSummary, creditCents) {
  if (!invoiceSummary || typeof invoiceSummary !== 'object' || Array.isArray(invoiceSummary)) {
    throw new Error('invoiceSummary must be a valid object');
  }
  if (!Number.isInteger(invoiceSummary.totalCents) || invoiceSummary.totalCents < 0) {
    throw new Error('invoiceSummary.totalCents must be a non-negative safe integer');
  }
  if (!Number.isInteger(creditCents) || creditCents < 0) {
    throw new Error('creditCents must be a non-negative safe integer');
  }
  if (creditCents > invoiceSummary.totalCents) {
    throw new Error('creditCents cannot exceed invoiceSummary.totalCents');
  }

  return {
    ...invoiceSummary,
    creditCents,
    netTotalCents: invoiceSummary.totalCents - creditCents,
  };
}

export function formatInvoiceCsvRow(fields) {
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new Error('fields must be a non-empty array');
  }
  return fields.map((field) => {
    if (field === null || field === undefined) {
      return '';
    }
    let str = String(field);
    if (/^[=+\-@]/.test(str)) {
      str = `'${str}`;
    }
    if (/[",\n\r]/.test(str)) {
      str = `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }).join(',');
}

export function splitInvoiceEvenly(totalCents, parts) {
  if (!Number.isInteger(totalCents) || totalCents < 0 || !Number.isSafeInteger(totalCents)) {
    throw new Error('totalCents must be a non-negative safe integer');
  }
  if (!Number.isInteger(parts) || parts < 1 || !Number.isSafeInteger(parts)) {
    throw new Error('parts must be a positive integer >= 1');
  }

  const base = Math.floor(totalCents / parts);
  const remainder = totalCents % parts;

  const result = new Array(parts);
  for (let i = 0; i < parts; i++) {
    result[i] = base + (i < remainder ? 1 : 0);
  }
  return result;
}

