import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prNumber, getVersionHistory } from '../src/versions.js';

test('prNumber le merge commit e squash', () => {
  assert.equal(prNumber('Merge pull request #88 from jppaivasilva/jppaivasilva-patch-2'), 88);
  assert.equal(prNumber('Corrige queda 405: usa a versao atual do WhatsApp Web (#92)'), 92);
  assert.equal(prNumber('Commit direto na main sem PR'), null);
  assert.equal(prNumber('Menciona (#5) no meio do texto'), null);
});

test('historico inclui PRs mergeados por squash', () => {
  const { items } = getVersionHistory();
  const prs = items.map((i) => i.pr);
  assert.ok(prs.includes(86), 'PR #86 (squash) deveria aparecer');
  assert.ok(prs.includes(88), 'PR #88 (merge) deveria aparecer');
  assert.equal(items.filter((i) => i.live).length, 1);
  assert.equal(items[0].live, true, 'o mais recente e o que esta no ar');
});
