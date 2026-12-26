'use strict';

const { createEliteAccess, createMemoryEliteStore } = require('../../lib/elite-access');

const SECRET = 'fixture-staging-operator-secret-32-bytes';

async function createEliteFixture(status = 'approved') {
  const store = createMemoryEliteStore();
  const access = createEliteAccess({ enabled: true, secret: SECRET, store });
  const application = await access.submitApplication({
    name: 'Test Applicant', organisation: 'Test Organisation',
    purpose: 'Bounded fixture for the staging elite gate.', acknowledged: true,
  });
  if (status === 'approved' || status === 'revoked') await access.transition(application.id, 'approve');
  if (status === 'refused') await access.transition(application.id, 'refuse');
  if (status === 'revoked') await access.transition(application.id, 'revoke');
  return { access, store, token: application.token, applicationId: application.id, operatorSecret: SECRET };
}

module.exports = { SECRET, createEliteFixture };
