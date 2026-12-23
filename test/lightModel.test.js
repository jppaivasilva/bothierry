import test from 'node:test';
import assert from 'node:assert/strict';
import { lightCompletion, LIGHT_MODEL } from '../src/lightModel.js';
import { AGENT_MODEL, generationParams } from '../src/agent.js';
import { editBotPhoto, pickMostImpactfulHeadline } from '../src/groupPhoto.js';

const clientWith = (create) => ({ chat: { completions: { create } } });

test('modelo leve: parametros de modelo que raciocina, sem temperature nem max_tokens', async () => {
  let req;
  await lightCompletion(clientWith(async (r) => ((req = r), {})), { messages: [], maxTokens: 100, response_format: { type: 'json_object' } });
  assert.equal(req.model, LIGHT_MODEL);
  assert.equal(req.max_completion_tokens, 1600);
  assert.equal(req.reasoning_effort, 'low');
  assert.deepEqual(req.response_format, { type: 'json_object' });
  assert.ok(!('temperature' in req) && !('max_tokens' in req) && !('maxTokens' in req));
});

test('modelo leve recusado (404): refaz no modelo do agente; outros erros sobem', async () => {
  const models = [];
  const ok = await lightCompletion(clientWith(async (r) => { models.push(r.model); if (models.length === 1) throw Object.assign(new Error('model not found'), { status: 404 }); return 'ok'; }), { messages: [], maxTokens: 10 });
  assert.equal(ok, 'ok');
  assert.deepEqual(models, [LIGHT_MODEL, AGENT_MODEL]);
  await assert.rejects(lightCompletion(clientWith(async () => { throw Object.assign(new Error('x'), { status: 429 }); }), { messages: [], maxTokens: 10 }), /x/);
});

test('gpt-6 no chat com funcoes: sem raciocinio e sem temperature', () => {
  assert.deepEqual(generationParams('gpt-6-luna', { maxTokens: 100, withTools: true }), { reasoning_effort: 'none', max_completion_tokens: 300 });
});

test('foto do grupo: escolhe a manchete e edita sem input_fidelity (recusado do gpt-image-2 em diante)', async () => {
  const picked = await pickMostImpactfulHeadline(clientWith(async () => ({ choices: [{ message: { content: '{"index":1,"persona":"juiz"}' } }] })), [{ title: 'STF decide' }]);
  assert.equal(picked.persona, 'juiz');
  let req;
  const buf = await editBotPhoto({ images: { edit: async (r) => ((req = r), { data: [{ b64_json: Buffer.from('png').toString('base64') }] }) } }, 'juiz');
  assert.equal(buf.toString(), 'png');
  assert.match(req.model, /^gpt-image-2\.6/);
  assert.equal('input_fidelity' in req, false);
});
