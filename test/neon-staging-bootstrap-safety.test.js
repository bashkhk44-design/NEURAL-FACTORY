'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('Neon staging bootstrap remains fail-closed', () => {
  const workflowPath = path.join(
    __dirname,
    '..',
    '.github',
    'workflows',
    'neon-staging-bootstrap.yml'
  );
  const workflow = fs.readFileSync(workflowPath, 'utf8');

  assert.match(workflow, /name: Neon Staging Bootstrap \(DISABLED\)/);
  assert.match(workflow, /bootstrap:\s*\n\s+if:\s*\$\{\{\s*false\s*\}\}/);
  assert.match(workflow, /Manual dispatch cannot override this condition/);
  assert.doesNotMatch(workflow, /npm run db:migrate|initDatabase\(\)|GRANT\s+/i);
});
