const { randomBytes, randomUUID, scrypt, timingSafeEqual, createHash } = require('node:crypto');
const { promisify } = require('node:util');
const { configurePasswordRecovery } = require('./password-recovery');

const derive = promisify(scrypt);
const lifetime = 7 * 24 * 60 * 60 * 1000;
const resetLifetime = 30 * 60 * 1000;
const resetCooldown = 2 * 60 * 1000;
const recoveryWindow = 10 * 60 * 1000;
const highlightLifetime = 30 * 24 * 60 * 60 * 1000;
const digest = token => createHash('sha256').update(token).digest('hex');
const publicAccount = ({ id, nome, tipo }) => ({ id, nome, tipo });
const clean = value => typeof value === 'string' ? value.trim() : '';
const emailOf = value => clean(value).toLowerCase();
const validEmail = email => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const validPassword = value => typeof value === 'string' && value.length >= 8 && value.length <= 128;
const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);

async function passwordCredentials(password) {
  const salt = randomBytes(16).toString('hex');
  return { salt, hash: (await derive(password, salt, 64)).toString('hex') };
}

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

function mountAccounts(app, store, recovery = configurePasswordRecovery()) {
  const highlights = new Map(Object.entries(JSON.parse(process.env.DICO_DESTAQUES || '{}')));
  const recoveryRequests = new Map();
  let recoveryWindowEnds = 0;
  function fail(res, status, erro) { return res.status(status).json({ erro }); }
  async function setSession(res, account, register = false) {
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const session = { hash: digest(token), user: account.id, expires: now + lifetime };
    if (!await store.createSession(session, now, register ? account : undefined, account.hash)) {
      return register ? fail(res, 409, 'Este e-mail já está cadastrado.')
        : fail(res, 401, 'E-mail, senha ou perfil incorreto.');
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
  function highlightStatus(account, now = Date.now()) {
    const managedUntil = highlights.get(account.email);
    const destaqueGerenciado = typeof managedUntil === 'string' && Date.parse(managedUntil) > now;
    const demoUntil = new Date(account.destaqueDemoAte);
    const destaqueAte = destaqueGerenciado ? managedUntil : demoUntil.getTime() > now ? demoUntil.toISOString() : null;
    return { destaque: destaqueAte !== null, destaqueAte, destaqueGerenciado };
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
        !validEmail(address) || !validPassword(senha)) {
      return fail(res, 400, 'Confira o nome, o e-mail e a senha de 8 a 128 caracteres.');
    }
    const professional = tipo === 'profissional';
    const parsedProfile = professional && validProfile(perfil || {});
    if (professional && !parsedProfile) return fail(res, 400, profileError);
    const credentials = await passwordCredentials(senha);
    const account = { id: randomUUID(), nome: clean(nome), tipo, email: address, ...credentials, ...(parsedProfile && { perfil: parsedProfile }) };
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
  app.get('/api/dico/recuperar-senha', (req, res) => {
    res.json({ demonstracao: !recovery });
  });
  app.post('/api/dico/recuperar-senha', (req, res) => {
    const email = emailOf(req.body?.email);
    if (!validEmail(email)) return fail(res, 400, 'Informe um e-mail válido.');
    if (!recovery) return fail(res, 503, 'A recuperação de senha está indisponível no momento.');

    const now = Date.now();
    if (now >= recoveryWindowEnds) {
      recoveryRequests.clear();
      recoveryWindowEnds = now + recoveryWindow;
    }
    const attempts = recoveryRequests.get(req.ip) || 0;
    if (attempts >= 60 || (!attempts && recoveryRequests.size >= 10000)) {
      res.set('Retry-After', String(Math.ceil((recoveryWindowEnds - now) / 1000)));
      return fail(res, 429, 'Muitas solicitações. Aguarde alguns minutos e tente novamente.');
    }
    recoveryRequests.set(req.ip, attempts + 1);

    res.status(202).json({ mensagem: 'Se o e-mail estiver cadastrado, você receberá um link para criar uma nova senha.' });
    sendPasswordReset(email, now).catch(() => console.error('Falha ao preparar a recuperação de senha.'));
  });
  async function sendPasswordReset(email, now) {
    const token = randomBytes(32).toString('hex');
    const hash = digest(token);
    const reset = { hash, expires: now + resetLifetime, requestedAt: now };
    if (!await store.savePasswordReset(email, reset, now - resetCooldown)) return;
    try {
      await recovery(email, token);
    } catch {
      console.error('Falha no envio do e-mail de recuperação de senha.');
    }
  }
  app.post('/api/dico/redefinir-senha', async (req, res) => {
    if (!recovery) return fail(res, 503, 'A recuperação de senha está indisponível no momento.');
    const { token, senha } = req.body || {};
    const invalidLink = 'Este link é inválido, já foi usado ou expirou. Solicite um novo.';
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return fail(res, 400, invalidLink);
    if (!validPassword(senha)) return fail(res, 400, 'Escolha uma senha de 8 a 128 caracteres.');

    const hash = digest(token);
    if (!await store.hasPasswordReset(hash, Date.now())) return fail(res, 400, invalidLink);
    const credentials = await passwordCredentials(senha);
    const tipo = await store.resetPassword(hash, credentials, Date.now());
    if (!tipo) return fail(res, 400, invalidLink);
    res.json({ tipo });
  });
  app.get('/api/dico/profissionais', async (req, res) => {
    const accounts = await store.listProfessionals();
    res.json(accounts.map(account => ({
      ...publicAccount(account), ...professionalProfile(account),
      avaliacao: account.avaliacao, destaque: highlightStatus(account).destaque,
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
      ...highlightStatus(req.account),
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
  app.post('/api/dico/destaque-profissional', async (req, res) => {
    const account = req.account;
    if (account.tipo !== 'profissional') return fail(res, 403, 'Esta opção é exclusiva para profissionais.');
    const { ativo } = req.body || {};
    if (typeof ativo !== 'boolean') return fail(res, 400, 'Informe se deseja ativar ou cancelar o destaque.');

    const now = Date.now();
    if (highlightStatus(account, now).destaqueGerenciado) return fail(res, 409, 'O destaque desta conta é gerenciado pelo Dico.');
    const perfil = professionalProfile(account);
    if (ativo && (!perfil.regiao || !perfil.servicos.length)) {
      return fail(res, 409, 'Informe sua região e seus serviços em Editar perfil para ativar o destaque.');
    }
    const destaqueDemoAte = await store.setDemoHighlight(account.id, now, ativo ? now + highlightLifetime : null);
    res.json(highlightStatus({ ...account, destaqueDemoAte }));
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
