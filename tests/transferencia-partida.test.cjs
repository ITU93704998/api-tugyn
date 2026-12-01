const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [root, process.cwd()] }));

function carregar({ redis = new Map(), limitado = [], semUpstash = false, appCheck = true } = {}) {
  const comandos = [];
  const appCheckObrigatorio = [];
  const fetchFalso = async (_url, init) => {
    const cmd = JSON.parse(init.body);
    comandos.push(cmd);
    if (cmd[0] === 'SET') {
      if (cmd.includes('NX') && redis.has(cmd[1])) return { ok: true, json: async () => ({ result: null }) };
      redis.set(cmd[1], cmd[2]);
      return { ok: true, json: async () => ({ result: 'OK' }) };
    }
    if (cmd[0] === 'GETDEL') {
      const v = redis.get(cmd[1]) ?? null;
      redis.delete(cmd[1]);
      return { ok: true, json: async () => ({ result: v }) };
    }
    throw Error('comando ' + cmd[0]);
  };
  const env = semUpstash ? {} : { UPSTASH_REDIS_REST_URL: 'https://redis', UPSTASH_REDIS_REST_TOKEN: 't' };
  const module = { exports: {} };
  const source = ts.transpileModule(fs.readFileSync(path.join(root, 'api/_lib/transferenciaPartida.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const deps = {
    'node:crypto': crypto,
    './appCheck': { verificarAppCheck: async (_req, res, _rota, obrigatorio) => { appCheckObrigatorio.push(obrigatorio); if (!appCheck) { res.status(401).json({ error: 'x' }); return false; } return true; } },
    './rateLimit': { dentroDoLimite: async (_k, acao) => !limitado.includes(acao) },
  };
  vm.runInNewContext(source, { exports: module.exports, module, require: (n) => { if (!(n in deps)) throw Error(n); return deps[n]; }, fetch: fetchFalso, AbortController, setTimeout, clearTimeout, Date, JSON, console: { log() {}, error() {} }, process: { env } });
  const chamar = async (body, method = 'POST') => {
    const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(v) { this.body = JSON.parse(JSON.stringify(v)); return this; } };
    await module.exports.handleTransferenciaPartida({ method, body, headers: { 'x-forwarded-for': '1.2.3.4' } }, res);
    return res;
  };
  return { chamar, comandos, redis, mod: module.exports, appCheckObrigatorio };
}

const ID = 'a'.repeat(64);
const DADOS = Buffer.from('partida criptografada de teste').toString('base64');

test('envia, recebe uma vez e apaga', async () => {
  const { chamar, comandos, appCheckObrigatorio } = carregar();
  const enviado = await chamar({ acao: 'enviar', id: ID, dados: DADOS });
  assert.equal(enviado.statusCode, 200);
  assert.equal(appCheckObrigatorio[0], true);
  assert.deepEqual(comandos[0].slice(3), ['EX', '900', 'NX']);
  const recebido = await chamar({ acao: 'receber', id: ID });
  assert.equal(recebido.statusCode, 200);
  assert.equal(recebido.body.dados, DADOS);
  assert.equal((await chamar({ acao: 'receber', id: ID })).statusCode, 404);
});

test('nao sobrescreve um envio com o mesmo id', async () => {
  const { chamar } = carregar();
  await chamar({ acao: 'enviar', id: ID, dados: DADOS });
  assert.equal((await chamar({ acao: 'enviar', id: ID, dados: DADOS })).statusCode, 409);
});

test('valida id, dados, metodo e acao', async () => {
  const { chamar, comandos } = carregar();
  assert.equal((await chamar({ acao: 'receber', id: 'tp:*' })).statusCode, 400);
  assert.equal((await chamar({ acao: 'enviar', id: ID, dados: 'nao e base64!' })).statusCode, 413);
  assert.equal((await chamar({ acao: 'enviar', id: ID, dados: 'A'.repeat(700_004) })).statusCode, 413);
  assert.equal((await chamar({ acao: 'apagar', id: ID })).statusCode, 400);
  assert.equal((await chamar({}, 'GET')).statusCode, 405);
  assert.equal(comandos.length, 0);
});

test('limite por IP, App Check e Redis ausente', async () => {
  assert.equal((await carregar({ limitado: ['transferir-partida-receber'] }).chamar({ acao: 'receber', id: ID })).statusCode, 429);
  assert.equal((await carregar({ limitado: ['transferir-partida-enviar'] }).chamar({ acao: 'enviar', id: ID, dados: DADOS })).statusCode, 429);
  assert.equal((await carregar({ appCheck: false }).chamar({ acao: 'receber', id: ID })).statusCode, 401);
  assert.equal((await carregar({ semUpstash: true }).chamar({ acao: 'enviar', id: ID, dados: DADOS })).statusCode, 503);
});
