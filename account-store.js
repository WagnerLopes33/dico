const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { postgresAccountStore } = require('./postgres-account-store');

const emptyData = () => ({ accounts: [], projects: [], reviews: [], sessions: [] });

function readFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return emptyData();
  }
}

function fileStore(file) {
  let data;
  const read = () => data ??= readFile(file);
  function change(update) {
    const next = structuredClone(read());
    const result = update(next);
    if (result === false) return false;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + '.tmp', JSON.stringify(next), { mode: 0o600 });
    renameSync(file + '.tmp', file);
    data = next;
    return result;
  }
  function stats(id) {
    const reviews = read().reviews.filter(review => review.target === id);
    const total = reviews.length;
    return { total, media: total ? reviews.reduce((sum, review) => sum + review.nota, 0) / total : null };
  }
  return {
    createSession(session, now, account, passwordHash) {
      return change(next => {
        if (account) {
          if (next.accounts.some(item => item.email === account.email)) return false;
          next.accounts.push(account);
        } else if (!next.accounts.some(item => item.id === session.user && item.hash === passwordHash)) {
          return false;
        }
        next.sessions = next.sessions.filter(item => item.expires > now);
        next.sessions.push(session);
        return true;
      });
    },
    findLogin: (email, tipo) => read().accounts.find(account => account.email === email && account.tipo === tipo),
    savePasswordReset(email, reset, retryBefore) {
      return change(next => {
        const account = next.accounts.find(item => item.email === email);
        if (!account || account.passwordReset?.requestedAt > retryBefore) return false;
        account.passwordReset = reset;
        return true;
      });
    },
    hasPasswordReset: (hash, now) => read().accounts.some(item =>
      item.passwordReset?.hash === hash && item.passwordReset.expires > now),
    resetPassword(hash, credentials, now) {
      return change(next => {
        const account = next.accounts.find(item => item.passwordReset?.hash === hash && item.passwordReset.expires > now);
        if (!account) return false;
        Object.assign(account, credentials);
        delete account.passwordReset;
        next.sessions = next.sessions.filter(item => item.user !== account.id);
        return account.tipo;
      });
    },
    findSessionAccount(hash, now) {
      const session = read().sessions.find(item => item.hash === hash && item.expires > now);
      return session && read().accounts.find(account => account.id === session.user);
    },
    listProfessionals: () => read().accounts.filter(account => account.tipo === 'profissional')
      .map(account => ({ ...account, avaliacao: stats(account.id) })),
    reviewsReceived: id => read().reviews.filter(review => review.target === id).map(review => ({
      nome: read().projects.find(project => project.id === review.project).nome,
      nota: review.nota,
      comentario: review.comentario,
    })),
    updateProfile(id, perfil) {
      return change(next => {
        const account = next.accounts.find(item => item.id === id);
        account.perfil = { ...account.perfil, ...perfil };
      });
    },
    setDemoHighlight(id, now, expires) {
      return change(next => {
        const account = next.accounts.find(item => item.id === id);
        if (expires === null) delete account.destaqueDemoAte;
        else if (!(account.destaqueDemoAte > now)) account.destaqueDemoAte = expires;
        return account.destaqueDemoAte ?? null;
      });
    },
    deleteSession: hash => change(next => { next.sessions = next.sessions.filter(item => item.hash !== hash); }),
    listProjects: id => read().projects.filter(project => [project.cliente, project.profissional].includes(id)).map(project => {
      const { id: otherId, nome, tipo } = read().accounts.find(account =>
        account.id === (project.cliente === id ? project.profissional : project.cliente));
      return {
        id: project.id, nome: project.nome, estado: project.estado,
        participante: { id: otherId, nome, tipo }, avaliacao: stats(otherId),
        enviada: read().reviews.find(review => review.project === project.id && review.author === id)?.nota ?? null,
      };
    }),
    isProfessional: id => read().accounts.some(account => account.id === id && account.tipo === 'profissional'),
    createProject(project) {
      return change(next => {
        if (next.projects.some(item => item.cliente === project.cliente &&
          item.obra === project.obra && item.profissional === project.profissional)) return false;
        next.projects.push(project);
        return true;
      });
    },
    changeProject(id, user, update) {
      return change(next => {
        const project = next.projects.find(item => item.id === id && [item.cliente, item.profissional].includes(user));
        const reviewed = next.reviews.some(item => item.project === id && item.author === user);
        const result = update(project, reviewed);
        if (result.review) next.reviews.push(result.review);
        else project.estado = result.state;
        return result.status;
      });
    },
  };
}

function openAccountStore({ dataFile, migrateLegacy = false } = {}) {
  const file = dataFile || process.env.DICO_DATA_FILE || join(__dirname, '.dico', 'dados.json');
  const url = !dataFile && process.env.DATABASE_URL;
  const importFile = !migrateLegacy && process.env.DICO_IMPORT_LOCAL_DATA === 'true' ? file : undefined;
  return url ? postgresAccountStore(url, process.env.DATABASE_URL_UNPOOLED, { importFile, migrateLegacy }) : fileStore(file);
}

module.exports = { openAccountStore };
