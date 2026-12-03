import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, normalize } from './server.js';
import { openAccountStore } from './account-store.js';
import { configurePasswordRecovery } from './password-recovery.js';

test('normaliza ofertas, remove preços inválidos, usados, duplicados e links inseguros', () => {
  const offer = { title: 'Argamassa 20 kg', source: 'Loja', extracted_price: 30, product_link: 'https://example.com/item' };
  assert.deepEqual(normalize([
    offer, offer, { ...offer, extracted_price: 0 },
    { ...offer, extracted_price: 10, second_hand_condition: 'Usado' },
    { ...offer, product_link: 'javascript:alert(1)' },
    { ...offer, title: 'Outra marca', extracted_price: 20 }
  ]).map(item => item.price), [20, 30]);
});

async function running(t, options) {
  const server = createServer(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('anuncia a demonstração e bloqueia operações de recuperação sem envio configurado', async t => {
  const base = await running(t, { accountStore: {}, passwordRecovery: null });
  const recovery = `${base}/api/dico/recuperar-senha`;
  assert.deepEqual(await (await fetch(recovery)).json(), { demonstracao: true });
  const post = (url, body) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post(recovery, { email: 'teste@example.com' })).status, 503);
  assert.equal((await post(`${base}/api/dico/redefinir-senha`, { token: 'a'.repeat(64), senha: 'senha-teste' })).status, 503);
});

test('recupera a senha de clientes e profissionais e invalida links e sessões', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dico-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataFile = join(dir, 'dados.json');
  const accountStore = openAccountStore({ dataFile });
  const sent = new EventEmitter();
  const emails = [];
  const passwordRecovery = configurePasswordRecovery({
    baseUrl: 'https://dico.example.com', apiKey: 'fake-key', from: 'Dico <dico@example.com>',
    fetcher: async (url, options) => {
      const email = JSON.parse(options.body);
      emails.push({ url, ...email });
      sent.emit('email', email);
      return new Response(null, { status: 200 });
    },
  });
  const base = await running(t, { accountStore, passwordRecovery });
  assert.deepEqual(await (await fetch(`${base}/api/dico/recuperar-senha`)).json(), { demonstracao: false });
  const post = (path, body) => fetch(`${base}/api/dico/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Host: 'outro.example.com' }, body: JSON.stringify(body),
  });
  const access = cookie => fetch(`${base}/api/dico/conta`, { headers: { Cookie: cookie } });
  const unknown = await post('recuperar-senha', { email: 'inexistente@example.com' });
  assert.equal(unknown.status, 202);
  const genericResponse = await unknown.json();

  for (const tipo of ['cliente', 'profissional']) {
    const email = `${tipo}@example.com`;
    const senha = 'senha-antiga';
    const registration = await post('cadastro', {
      nome: 'Pessoa teste', tipo, email, senha,
      ...(tipo === 'profissional' && { perfil: { regiao: 'São Paulo', servicos: ['pintura'], whatsapp: '11987654321' } }),
    });
    assert.equal(registration.status, 200);
    const cookie = registration.headers.get('set-cookie').split(';')[0];
    assert.equal((await access(cookie)).status, 200);

    const expiredToken = 'a'.repeat(64);
    const hash = createHash('sha256').update(expiredToken).digest('hex');
    await accountStore.savePasswordReset(email, { hash, expires: Date.now() - 1000, requestedAt: 0 }, 0);
    assert.equal((await post('redefinir-senha', { token: expiredToken, senha: 'senha-nova' })).status, 400);

    const delivery = once(sent, 'email');
    const request = await post('recuperar-senha', { email: email.toUpperCase() });
    assert.equal(request.status, 202);
    assert.deepEqual(await request.json(), genericResponse);
    const [mail] = await delivery;
    assert.deepEqual(mail.to, [email]);
    assert.equal(emails.at(-1).url, 'https://api.resend.com/emails');
    const link = new URL(mail.text.match(/https:\/\/\S+/)[0]);
    assert.equal(link.origin + link.pathname, 'https://dico.example.com/recuperar-senha.html');
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.ok(!(await readFile(dataFile, 'utf8')).includes(token));
    const repeated = await post('recuperar-senha', { email });
    assert.deepEqual(await repeated.json(), genericResponse);

    assert.equal((await post('redefinir-senha', { token, senha: 'curta' })).status, 400);
    const attempts = await Promise.all([1, 2].map(() => post('redefinir-senha', { token, senha: 'senha-nova' })));
    assert.deepEqual(attempts.map(attempt => attempt.status).sort(), [200, 400]);
    assert.deepEqual(await attempts.find(attempt => attempt.ok).json(), { tipo });
    assert.equal((await access(cookie)).status, 401);
    assert.equal((await post('login', { email, senha, tipo })).status, 401);
    assert.equal((await post('login', { email, senha: 'senha-nova', tipo })).status, 200);
  }
  assert.deepEqual(emails.map(mail => mail.to[0]), ['cliente@example.com', 'profissional@example.com']);
});

test('profissional ativa e cancela o destaque demonstrativo no painel e na busca', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dico-highlight-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataFile = join(dir, 'dados.json');
  const base = await running(t, { dataFile });
  const call = (server, path, body, cookie) => fetch(`${server}/api/dico/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  async function register(tipo, perfil) {
    const result = await call(base, 'cadastro', { nome: tipo, tipo, email: `${tipo}@example.test`, senha: 'senha-teste', perfil });
    assert.equal(result.status, 200);
    return result.headers.get('set-cookie').split(';')[0];
  }

  const path = 'destaque-profissional';
  assert.equal((await call(base, path, { ativo: true })).status, 401);
  const client = await register('cliente');
  assert.equal((await call(base, path, { ativo: true }, client)).status, 403);
  const pro = await register('profissional', { regiao: 'São Paulo', servicos: ['pintura'], whatsapp: '11987654321' });
  assert.equal((await call(base, path, { ativo: 'true' }, pro)).status, 400);

  const before = Date.now();
  const activation = await call(base, path, { ativo: true }, pro);
  assert.equal(activation.status, 200);
  const active = await activation.json();
  assert.equal(active.destaque, true);
  assert.equal(active.destaqueGerenciado, false);
  const duration = 30 * 24 * 60 * 60 * 1000;
  assert.ok(Date.parse(active.destaqueAte) >= before + duration && Date.parse(active.destaqueAte) <= Date.now() + duration);
  assert.deepEqual(await (await call(base, path, { ativo: true }, pro)).json(), active);
  const [featured] = await (await call(base, 'profissionais')).json();
  assert.equal(featured.destaque, true);

  const reloaded = await running(t, { dataFile });
  const panel = await (await call(reloaded, 'conta', undefined, pro)).json();
  assert.equal(panel.destaqueAte, active.destaqueAte);
  const cancelled = await call(reloaded, path, { ativo: false }, pro);
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { destaque: false, destaqueAte: null, destaqueGerenciado: false });
  assert.deepEqual(await (await call(reloaded, 'profissionais')).json(), [{ ...featured, destaque: false }]);
});

test('restringe o projeto aos participantes e libera as avaliações após a conclusão', async t => {
  const previousHighlights = process.env.DICO_DESTAQUES;
  process.env.DICO_DESTAQUES = JSON.stringify({ 'pintor@example.com': new Date(Date.now() + 600_000).toISOString() });
  t.after(() => {
    if (previousHighlights === undefined) delete process.env.DICO_DESTAQUES;
    else process.env.DICO_DESTAQUES = previousHighlights;
  });
  const dir = await mkdtemp(join(tmpdir(), 'dico-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataFile = join(dir, 'dados.json');
  const base = await running(t, { dataFile });
  const call = (path, body, cookie) => fetch(base + '/api/dico/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  async function register(nome, tipo, perfil) {
    const response = await call('cadastro', { nome, tipo, email: nome + '@example.com', senha: 'senha-teste', perfil });
    assert.equal(response.status, 200);
    return { ...(await response.json()).conta, cookie: response.headers.get('set-cookie').split(';')[0] };
  }
  assert.equal((await call('conta')).status, 401);
  const client = await register('Cliente', 'cliente');
  const perfil = { regiao: 'Zona Leste, São Paulo', servicos: ['pintura'], whatsapp: '11987654321', sobre: 'Atende aos sábados' };
  const dadosProfissional = { nome: 'Pintor', tipo: 'profissional', email: 'Pintor@example.com', senha: 'senha-teste' };
  assert.equal((await call('cadastro', dadosProfissional)).status, 400);
  for (const whatsapp of [undefined, '', '123456789', 'ddd 11987654321']) {
    assert.equal((await call('cadastro', { ...dadosProfissional, perfil: { ...perfil, whatsapp } })).status, 400);
  }
  assert.equal((await call('cadastro', {
    ...dadosProfissional, perfil: { ...perfil, servicos: [] },
  })).status, 400);
  const professional = await register('Pintor', 'profissional', perfil);
  const published = await (await call('profissionais')).json();
  assert.equal(published[0].sobre, perfil.sobre);
  const stranger = await register('Outro', 'cliente');
  assert.equal((await call('perfil-profissional', perfil, client.cookie)).status, 403);
  assert.equal((await call('perfil-profissional', { ...perfil, whatsapp: '' }, professional.cookie)).status, 400);
  assert.equal((await call('perfil-profissional', { ...perfil, whatsapp: '(11) 98765-4321', destaque: false }, professional.cookie)).status, 200);
  assert.equal((await call('destaque-profissional', { ativo: false }, professional.cookie)).status, 409);
  const ownProfile = await (await call('conta', undefined, professional.cookie)).json();
  assert.equal(ownProfile.conta.email, 'pintor@example.com');
  assert.equal(ownProfile.perfil.whatsapp, perfil.whatsapp);
  assert.equal((await call('login', { email: 'Pintor@example.com', senha: 'senha-teste', tipo: 'cliente' })).status, 401);
  assert.equal((await call('login', { email: 'Pintor@example.com', senha: 'senha-teste', tipo: 'profissional' })).status, 200);
  const creation = await call('projetos', { obra: 'obra-1', nome: 'Reforma', profissional: professional.id }, client.cookie);
  assert.equal(creation.status, 201);
  const { id } = await creation.json();
  const change = (action, cookie, body = {}) => call(`projetos/${id}/${action}`, body, cookie);
  assert.equal((await change('aceitar', stranger.cookie)).status, 404);
  assert.equal((await change('aceitar', client.cookie)).status, 409);
  assert.equal((await change('finalizar', client.cookie)).status, 409);
  assert.equal((await change('aceitar', professional.cookie)).status, 200);
  assert.equal((await change('avaliar', client.cookie, { nota: 5 })).status, 409);
  assert.equal((await change('finalizar', professional.cookie)).status, 409);
  assert.equal((await change('finalizar', client.cookie)).status, 200);
  assert.equal((await change('avaliar', client.cookie, { nota: 9 })).status, 400);
  assert.equal((await change('avaliar', client.cookie, { nota: 5, comentario: 'Ótimo trabalho' })).status, 201);
  assert.equal((await change('avaliar', client.cookie, { nota: 4 })).status, 409);
  assert.equal((await change('avaliar', professional.cookie, { nota: 4 })).status, 201);
  const clientAccount = await (await call('conta', undefined, client.cookie)).json();
  assert.deepEqual(clientAccount.avaliacao, { media: 4, total: 1 });
  const directory = await (await call('profissionais')).json();
  assert.deepEqual(directory, [{ id: professional.id, nome: 'Pintor', tipo: 'profissional', ...perfil, avaliacao: { total: 1, media: 5 }, destaque: true }]);
  assert.equal((await fetch(base + '/.dico/dados.json')).status, 404);
  assert.equal((await call('sair', {}, client.cookie)).status, 200);
  assert.equal((await call('conta', undefined, client.cookie)).status, 401);

  process.env.DICO_DESTAQUES = JSON.stringify({ 'pintor@example.com': new Date(Date.now() - 600_000).toISOString() });
  const reloaded = await running(t, { dataFile });
  const restored = await fetch(reloaded + '/api/dico/conta', { headers: { Cookie: professional.cookie } });
  assert.equal(restored.status, 200);
  assert.deepEqual((await restored.json()).recebidas, [{ nome: 'Reforma', nota: 5, comentario: 'Ótimo trabalho' }]);
  const afterExpiry = await (await fetch(reloaded + '/api/dico/profissionais')).json();
  assert.deepEqual(afterExpiry, [{ ...directory[0], destaque: false }]);
  for (const page of ['', 'conta.html', 'precos.html', 'calculadora.html']) {
    const response = await fetch(reloaded + '/' + page);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /src="vlibras\.js"/);
  }
  assert.equal((await fetch(reloaded + '/assets/dico_acenando.png')).status, 200);
});

test('modo demo explícito, cache e arquivos privados protegidos', async t => {
  const base = await running(t, { key: '', allowDemo: true });
  const first = await (await fetch(`${base}/api/precos?categoria=argamassa`)).json();
  assert.equal(first.demo, true);
  assert.equal(first.offers.length, 3);
  assert.equal(first.offers[0].link, null);
  const second = await (await fetch(`${base}/api/precos?categoria=argamassa`)).json();
  assert.equal(second.cached, true);
  assert.equal(second.updatedAt, first.updatedAt);
  assert.equal((await fetch(`${base}/.env`)).status, 404);
  assert.equal((await fetch(`${base}/server.js`)).status, 404);
});

test('provedor real recebe parâmetros e erros não expõem credenciais', async t => {
  const base = await running(t, { key: 'segredo', fetcher: async url => {
    const params = new URL(url).searchParams;
    assert.equal(params.get('gl'), 'br');
    assert.equal(params.get('engine'), 'google_shopping');
    assert.equal(params.get('api_key'), 'segredo');
    assert.equal(params.get('q'), 'Argamassa AC-II 20 kg');
    return { ok: true, json: async () => ({ error: 'segredo interno' }) };
  } });
  const response = await fetch(`${base}/api/precos?categoria=argamassa&detalhes=AC-II+20+kg`);
  assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes('segredo'));
});

test('ofertas preservam origem e são filtradas pela categoria e pelo tipo de produto', async t => {
  const offer = { title: 'Argamassa AC-II', source: 'Loja', extracted_price: 42, product_link: 'https://example.com' };
  const base = await running(t, { key: 'chave', fetcher: async () => ({
    ok: true,
    json: async () => ({ shopping_results: [
      offer,
      { ...offer, title: 'Rejunte flexível' },
      { ...offer, title: 'Removedor de argamassa' },
      { ...offer, title: 'Desempenadeira para argamassa' },
      { ...offer, title: 'Paracetamol' },
    ] }),
  }) });
  const data = await (await fetch(`${base}/api/precos?categoria=argamassa`)).json();
  assert.equal(data.demo, false);
  assert.equal(data.offers.length, 1);
  assert.equal(data.offers[0].price, 42);
  assert.equal(data.source, 'SerpApi / Google Shopping');
});

test('a busca de tinta prioriza produtos de obra e filtra anúncios fora da categoria', async t => {
  const produto = { source: 'Loja', extracted_price: 80, product_link: 'https://example.com' };
  const tintasDeObra = ['Tinta Acrílica Fosca para Parede 18 L', 'Esmalte Sintético 900 mL', 'Tinta Epóxi para Piso'];
  const outrasTintas = [
    'Tinta Guache 250 mL', 'Tinta Acrílica para Artesanato 60 mL', 'Tinta Aquarela',
    'Tintas Escolares', 'Tinta para Tecidos', 'Tinta para Pintura a Dedo', 'Tinta para Impressora',
  ];
  const base = await running(t, { key: 'chave', fetcher: async url => {
    assert.equal(new URL(url).searchParams.get('q'), 'Tinta para construção -guache -artesanato -aquarela -"para tecido" -"pintura a dedo"');
    return { ok: true, json: async () => ({
      shopping_results: [...outrasTintas, ...tintasDeObra].map(title => ({ ...produto, title })),
    }) };
  } });
  const response = await fetch(`${base}/api/precos?categoria=tinta`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.offers.map(o => o.title), tintasDeObra);
});

test('a busca de tinta aceita títulos que colocam o acabamento antes do tipo de tinta', async t => {
  const produto = { source: 'Loja', extracted_price: 80, product_link: 'https://example.com' };
  const base = await running(t, { key: 'chave', fetcher: async () => ({
    ok: true,
    json: async () => ({ shopping_results: [
      { ...produto, title: 'Tinta Fosca Acrílica Branco Neve 18 L' },
      { ...produto, title: 'Tinta Fosca Esmalte Branco Neve 18 L' },
      { ...produto, title: 'Tinta Acrílica Fosca para Artesanato Branco Neve 60 mL' },
    ] }),
  }) });
  const params = new URLSearchParams({ categoria: 'tinta', detalhes: 'Acrílica Fosco Branco Neve 18 L' });
  const response = await fetch(`${base}/api/precos?${params}`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.offers.map(o => o.title), ['Tinta Fosca Acrílica Branco Neve 18 L']);
});

test('a categoria tinta aceita busca por PVA sem retornar tinta acrílica', async t => {
  const produto = { source: 'Loja', extracted_price: 80, product_link: 'https://example.com' };
  const base = await running(t, { key: 'chave', fetcher: async url => {
    assert.equal(new URL(url).searchParams.get('q'), 'Tinta Látex PVA branco neve 18 L -guache -artesanato -aquarela -"para tecido" -"pintura a dedo"');
    return { ok: true, json: async () => ({ shopping_results: [
      { ...produto, title: 'Latex PVA Branco Neve 18L Clássica Suvinil' },
      { ...produto, title: 'Tinta Acrílica Fosca Branco Neve 18 L' },
    ] }) };
  } });
  const params = new URLSearchParams({ categoria: 'tinta', detalhes: 'Látex PVA branco neve 18 L' });
  const response = await fetch(`${base}/api/precos?${params}`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.offers.map(o => o.title), ['Latex PVA Branco Neve 18L Clássica Suvinil']);
});

test('cada categoria de tinta filtra anúncios pelo tipo escolhido', async t => {
  const produto = { source: 'Loja', extracted_price: 80, product_link: 'https://example.com' };
  const casos = [
    ['tinta-acrilica', 'Tinta acrílica', 'Tinta Acrílica Fosca'],
    ['tinta-latex-pva', 'Tinta látex PVA', 'Látex PVA Branco Neve'],
    ['esmalte-sintetico', 'Esmalte sintético', 'Esmalte Brilhante Sintético'],
    ['tinta-epoxi', 'Tinta epóxi', 'Tinta Epóxi para Piso'],
    ['borracha-liquida', 'Borracha líquida', 'Borracha Líquida Fosca'],
  ];
  const titles = [...casos.map(([, , title]) => title), 'Tinta Acrílica para Artesanato'];
  for (const [categoria, label, title] of casos) {
    await t.test(categoria, async subtest => {
      const base = await running(subtest, { key: 'chave', fetcher: async url => {
        assert.ok(new URL(url).searchParams.get('q').startsWith(`${label} 3,6 L -guache `));
        return { ok: true, json: async () => ({
          shopping_results: titles.map(title => ({ ...produto, title })),
        }) };
      } });
      const params = new URLSearchParams({ categoria, detalhes: '3,6 L' });
      const response = await fetch(`${base}/api/precos?${params}`);
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.deepEqual(data.offers.map(o => o.title), [title]);
    });
  }
});

test('Express serve a interface e a API, com erro quando falta a chave em produção', async t => {
  const base = await running(t, { key: '', allowDemo: false });
  assert.equal((await fetch(base)).status, 200);
  assert.match(await (await fetch(base + '/precos.html')).text(), /search-prices/);
  const status = await (await fetch(base + '/api/status')).json();
  assert.equal(status.status, 'online');
  const response = await fetch(base + '/api/precos?categoria=argamassa');
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /SERPAPI_API_KEY/);
});

test('categorias e detalhes inválidos são rejeitados antes da consulta', async t => {
  let calls = 0;
  const base = await running(t, { key: 'chave', fetcher: async () => { calls++; } });
  const categories = await (await fetch(base + '/api/precos/categorias')).json();
  assert.deepEqual(categories.map(({ id }) => id), [
    'tinta', 'tinta-acrilica', 'tinta-latex-pva', 'esmalte-sintetico', 'tinta-epoxi', 'borracha-liquida',
    'selador', 'massa', 'piso', 'azulejo', 'argamassa', 'rejunte', 'rodape', 'contrapiso',
  ]);
  for (const query of ['q=paracetamol', 'categoria=medicamento', 'categoria=constructor',
    'categoria=argamassa&detalhes=paracetamol', 'categoria=argamassa&detalhes=desempenadeira',
    'categoria=tinta-guache',
    'categoria=tinta&categoria=piso', 'categoria=tinta&detalhes=' + 'a'.repeat(81)]) {
    const response = await fetch(base + '/api/precos?' + query);
    assert.equal(response.status, 400, query);
  }
  assert.equal(calls, 0);
});
