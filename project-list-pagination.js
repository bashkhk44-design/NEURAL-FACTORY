'use strict';

function getPageWindow(total, requestedPage, pageSize = 10) {
  const parsedTotal = Number(total);
  const safeTotal = Number.isFinite(parsedTotal) ? Math.max(0, Math.trunc(parsedTotal)) : 0;
  const safePageSize = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : 10;
  const pageCount = Math.max(1, Math.ceil(safeTotal / safePageSize));
  const parsedPage = Number(requestedPage);
  const requested = Number.isFinite(parsedPage) ? Math.trunc(parsedPage) : 0;
  const page = Math.min(Math.max(0, requested), pageCount - 1);

  return {
    page,
    pageCount,
    pageSize: safePageSize,
    offset: page * safePageSize,
    total: safeTotal
  };
}

module.exports = { getPageWindow };
