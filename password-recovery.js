function configurePasswordRecovery({
  baseUrl = process.env.DICO_PUBLIC_URL,
  apiKey = process.env.RESEND_API_KEY,
  from = process.env.DICO_EMAIL_FROM,
  fetcher = fetch,
} = {}) {
  if (!baseUrl || !apiKey || !from) return null;
  const url = parseUrl(baseUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url?.hostname);
  if (!url || url.username || url.password || !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    console.error('DICO_PUBLIC_URL inválida para recuperação de senha.');
    return null;
  }

  return async (email, token) => {
    const link = new URL('/recuperar-senha.html', url);
    link.hash = 'token=' + token;
    const response = await fetcher('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [email],
        subject: 'Redefina sua senha no Dico',
        text: `Para criar uma nova senha, abra o link abaixo. Ele expira em 30 minutos e pode ser usado uma vez.\n\n${link.href}\n\nSe você não solicitou a recuperação, ignore este e-mail.`,
      }),
      signal: AbortSignal.timeout(10000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('Envio de e-mail recusado.');
  };
}

function parseUrl(value) {
  try { return new URL(value); }
  catch { return null; }
}

module.exports = { configurePasswordRecovery };
