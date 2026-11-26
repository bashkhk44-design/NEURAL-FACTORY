'use strict';

const { getPageWindow } = require('./project-list-pagination');

const ELIGIBLE_PROJECTS_WHERE = `
  FROM client_projects p
  WHERE p.status = 'spec_approved'
    AND EXISTS (
      SELECT 1
      FROM project_specs s
      WHERE s.project_id = p.id
        AND s.status = 'approved'
        AND s.version = (
          SELECT MAX(latest.version)
          FROM project_specs latest
          WHERE latest.project_id = p.id AND latest.status = 'approved'
        )
    )
    AND EXISTS (
      SELECT 1
      FROM project_specs s
      JOIN project_release_candidates r
        ON r.project_id = p.id
       AND r.spec_version = s.version
       AND r.status = 'approved'
      JOIN project_deployment_authorizations a
        ON a.release_id = r.id
       AND a.status = 'authorized'
      WHERE s.project_id = p.id
        AND s.status = 'approved'
        AND s.version = (
          SELECT MAX(latest.version)
          FROM project_specs latest
          WHERE latest.project_id = p.id AND latest.status = 'approved'
        )
    )
`;

async function getEligibleProjectPage(pool, requestedPage = 0, pageSize = 5) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('A PostgreSQL query interface is required');
  }

  const countResult = await pool.query(
    'SELECT COUNT(*)::int AS count ' + ELIGIBLE_PROJECTS_WHERE
  );
  const total = Number(countResult.rows[0]?.count || 0);
  const pageWindow = getPageWindow(total, requestedPage, pageSize);

  if (total === 0) return { ...pageWindow, rows: [] };

  const result = await pool.query(
    'SELECT p.id, p.name, p.business_type ' + ELIGIBLE_PROJECTS_WHERE +
    ' ORDER BY p.updated_at DESC, p.id DESC LIMIT $1 OFFSET $2',
    [pageWindow.pageSize, pageWindow.offset]
  );

  return { ...pageWindow, rows: result.rows };
}

module.exports = { getEligibleProjectPage };
