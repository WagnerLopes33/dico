const { randomBytes, randomUUID, scrypt, timingSafeEqual, createHash } = require('node:crypto');
const { promisify } = require('node:util');

const derive = promisify(scrypt);
const lifetime = 7 * 24 * 60 * 60 * 1000;
const digest = token => createHash('sha256').update(token).digest('hex');
const publicAccount = ({ id, nome, tipo }) => ({ id, nome, tipo });
const clean = value => typeof value === 'string' ? value.trim() : '';
const emailOf = value => clean(value).toLowerCase();
const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);

function validProfile({ regiao, servicos, whatsapp, sobre } = {}) {
  const contact = clean(whatsapp);
  const phone = contact.replace(/\D/g, '');
  if (!clean(regiao) || clean(regiao).length > 100 ||
      !Array.isArray(servicos) || !servicos.length || servicos.length > 14 ||
      !servicos.every(item => typeof item === 'string' && /^[a-z_]{1,30}$/.test(item)) ||
      !/^[\d\s().-]+$/.test(contact) || !/^\d{10,11}$/.test(phone) || clean(sobre).length > 200) return null;
  return { regiao: clean(regiao), servicos: [...new Set(servicos)], whatsapp: phone,
    ...(sobre !== undefined && { sobre: clean(sobre) }) };
}

const profileError = 'Informe uma região, pelo menos um serviço e um WhatsApp válido com DDD. A descrição pode ter até 200 caracteres.';

class AccountError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function mountAccounts(app, store) {
  const highlights = new Map(Object.entries(JSON.parse(process.env.DICO_DESTAQUES || '{}')));
  function fail(res, status, erro) { return res.status(status).json({ erro }); }
  async function setSession(res, account, register = false) {
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const session = { hash: digest(token), user: account.id, expires: now + lifetime };
    if (!await store.createSession(session, now, register ? account : undefined)) {
      return fail(res, 409, 'Este e-mail já está cadastrado.');
    }
    res.cookie('dico_session', token, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: lifetime });
    res.json({ conta: publicAccount(account) });
  }
  const sessionHash = req => {
    const token = req.headers.cookie?.match(/(?:^|;\s*)dico_session=([a-f0-9]{64})(?:;|$)/)?.[1];
    return token && digest(token);
  };
  function professionalProfile(account) {
    return { regiao: '', servicos: [], whatsapp: '', ...account.perfil };
  }
  function highlighted(account) {
    const expires = highlights.get(account.email);
    return typeof expires === 'string' && Date.parse(expires) > Date.now();
  }
  app.use('/api/dico', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'POST' && !req.is('application/json')) return fail(res, 415, 'Envie os dados em JSON.');
    next();
  });
  app.post('/api/dico/cadastro', async (req, res) => {
    const { nome, tipo, email, senha, perfil } = req.body || {};
    const address = emailOf(email);
    if (!clean(nome) || clean(nome).length > 100 || !['cliente', 'profissional'].includes(tipo) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) || address.length > 254 ||
        typeof senha !== 'string' || senha.length < 8 || senha.length > 128) {
      return fail(res, 400, 'Confira o nome, o e-mail e a senha de 8 a 128 caracteres.');
    }
    const professional = tipo === 'profissional';
    const parsedProfile = professional && validProfile(perfil || {});
    if (professional && !parsedProfile) return fail(res, 400, profileError);
    const salt = randomBytes(16).toString('hex');
    const hash = (await derive(senha, salt, 64)).toString('hex');
    const account = { id: randomUUID(), nome: clean(nome), tipo, email: address, salt, hash, ...(parsedProfile && { perfil: parsedProfile }) };
    await setSession(res, account, true);
  });
  app.post('/api/dico/login', async (req, res) => {
    const { email, senha, tipo } = req.body || {};
    if (typeof senha !== 'string' || senha.length > 128) return fail(res, 400, 'Confira os dados da conta.');
    const account = ['cliente', 'profissional'].includes(tipo) && await store.findLogin(emailOf(email), tipo);
    const hash = await derive(senha, account?.salt || 'dico-login', 64);
    if (!account || !timingSafeEqual(hash, Buffer.from(account.hash, 'hex'))) return fail(res, 401, 'E-mail, senha ou perfil incorreto.');
    await setSession(res, account);
  });
  app.get('/api/dico/profissionais', async (req, res) => {
    const accounts = await store.listProfessionals();
    res.json(accounts.map(account => ({
      ...publicAccount(account), ...professionalProfile(account),
      avaliacao: account.avaliacao, destaque: highlighted(account),
    })));
  });
  app.use('/api/dico', async (req, res, next) => {
    const hash = sessionHash(req);
    if (!hash) return fail(res, 401, 'Entre na sua conta para continuar.');
    req.account = await store.findSessionAccount(hash, Date.now());
    if (!req.account) return fail(res, 401, 'Entre na sua conta para continuar.');
    next();
  });
  app.get('/api/dico/conta', async (req, res) => {
    const id = req.account.id;
    const professional = req.account.tipo === 'profissional';
    const recebidas = await store.reviewsReceived(id);
    const total = recebidas.length;
    const media = total ? recebidas.reduce((sum, review) => sum + review.nota, 0) / total : null;
    const profile = professional ? {
      perfil: professionalProfile(req.account),
      destaque: highlighted(req.account),
      destaqueAte: highlighted(req.account) ? highlights.get(req.account.email) : null,
    } : {};
    const conta = { ...publicAccount(req.account), ...(professional && { email: req.account.email }) };
    res.json({ conta, avaliacao: { total, media }, recebidas, ...profile });
  });
  app.post('/api/dico/perfil-profissional', async (req, res) => {
    if (req.account.tipo !== 'profissional') return fail(res, 403, 'Esta opção é exclusiva para profissionais.');
    const perfil = validProfile(req.body || {});
    if (!perfil) return fail(res, 400, profileError);
    await store.updateProfile(req.account.id, perfil);
    res.json({ perfil });
  });
  app.post('/api/dico/sair', async (req, res) => {
    await store.deleteSession(sessionHash(req));
    res.clearCookie('dico_session', { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' });
    res.json({});
  });
  app.get('/api/dico/projetos', async (req, res) => {
    res.json(await store.listProjects(req.account.id));
  });
  app.post('/api/dico/projetos', async (req, res) => {
    if (req.account.tipo !== 'cliente') return fail(res, 403, 'Somente clientes podem vincular um profissional.');
    const { profissional, nome, obra } = req.body || {};
    if (!clean(nome) || clean(nome).length > 120 || !clean(obra) || clean(obra).length > 100 ||
        !isUuid(profissional) || !await store.isProfessional(profissional)) {
      return fail(res, 400, 'Escolha uma obra e um profissional com conta no Dico.');
    }
    const project = { id: randomUUID(), obra, nome: clean(nome), cliente: req.account.id, profissional, estado: 'pendente' };
    if (!await store.createProject(project)) {
      return fail(res, 409, 'Este profissional já foi convidado para esta obra.');
    }
    res.status(201).json({ id: project.id });
  });
  app.post('/api/dico/projetos/:id/:acao', async (req, res) => {
    const user = req.account.id;
    if (!isUuid(req.params.id)) return fail(res, 404, 'Projeto não encontrado.');
    const status = await store.changeProject(req.params.id, user, (project, alreadyReviewed) => {
      if (!project) throw new AccountError(404, 'Projeto não encontrado.');
      const { acao } = req.params;
      const states = { aceitar: 'andamento', recusar: 'recusado', finalizar: 'finalizado' };
      const allowed = (acao === 'aceitar' || acao === 'recusar') && user === project.profissional && project.estado === 'pendente'
        || acao === 'finalizar' && user === project.cliente && project.estado === 'andamento';
      if (allowed) {
        return { state: states[acao], status: 200 };
      }
      if (acao !== 'avaliar' || project.estado !== 'finalizado') {
        throw new AccountError(409, 'Esta ação não está disponível para o projeto.');
      }
      const { nota, comentario } = req.body || {};
      if (!Number.isInteger(nota) || nota < 1 || nota > 5 || clean(comentario).length > 500) {
        throw new AccountError(400, 'Informe uma nota de 1 a 5 e até 500 caracteres.');
      }
      if (alreadyReviewed) {
        throw new AccountError(409, 'Você já avaliou este projeto.');
      }
      const target = project.cliente === user ? project.profissional : project.cliente;
      return { review: { project: project.id, author: user, target, nota, comentario: clean(comentario) }, status: 201 };
    });
    res.status(status).json({});
  });
  app.use('/api/dico', (error, req, res, next) => {
    if (error instanceof AccountError) return fail(res, error.status, error.message);
    next(error);
  });
}

module.exports = { mountAccounts };
