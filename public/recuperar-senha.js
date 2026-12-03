const requestForm = document.querySelector('#request-reset');
const resetForm = document.querySelector('#reset-password');
const title = document.querySelector('#recovery-title');
const description = document.querySelector('#recovery-description');
const message = document.querySelector('#recovery-status');
const error = document.querySelector('#recovery-error');
const requestAgain = document.querySelector('#request-again');
const returnToLogin = document.querySelector('#return-to-login');
const demoNotice = document.querySelector('#recovery-demo');
const simulateLink = document.querySelector('#simulate-link');
const token = new URLSearchParams(location.hash.slice(1)).get('token');
const selectedType = new URLSearchParams(location.search).get('tipo');
let demo = true;

function loginFor(tipo) {
    if (tipo === 'cliente' || tipo === 'profissional') returnToLogin.href = 'conta.html?tipo=' + tipo;
}

function bindRecoveryForm(form, handler) {
    const button = form.querySelector('button[type="submit"]');
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (button.disabled) return;
        button.disabled = true;
        error.textContent = '';
        message.textContent = '';
        try { await handler(Object.fromEntries(new FormData(form))); }
        catch (failure) { error.textContent = failure.message; }
        finally { button.disabled = false; }
    });
}

async function recoveryApi(path, fields) {
    const options = fields ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
    } : { signal: AbortSignal.timeout?.(3000) };
    const response = await fetch('/api/dico/' + path, options).catch(() => null);
    const data = await response?.json().catch(() => null);
    if (!response?.ok || !data) {
        throw new Error(data?.erro || 'Não foi possível concluir a operação. Tente novamente.');
    }
    return data;
}

function showResetForm() {
    title.textContent = 'Crie uma nova senha';
    description.textContent = 'Use de 8 a 128 caracteres.';
    requestAgain.hidden = false;
    resetForm.hidden = false;
}

async function initializeRecovery() {
    loginFor(selectedType);
    if (selectedType === 'cliente' || selectedType === 'profissional') {
        requestAgain.href = 'recuperar-senha.html?tipo=' + selectedType;
    }
    const settings = await recoveryApi('recuperar-senha').catch(() => null);
    demo = settings?.demonstracao !== false;
    demoNotice.hidden = !demo;

    if (token !== null) {
        requestAgain.hidden = false;
        if (demo) {
            error.textContent = 'A recuperação por link está indisponível no modo demonstração.';
            requestAgain.textContent = 'Iniciar demonstração';
        } else if (/^[a-f0-9]{64}$/.test(token)) {
            showResetForm();
        } else error.textContent = 'Este link é inválido. Solicite um novo.';
        return;
    }

    description.textContent = demo ? 'Informe um e-mail fictício para simular a recuperação.'
        : 'Informe o e-mail da sua conta para receber um link de recuperação.';
    if (demo) requestForm.querySelector('button').textContent = 'Simular envio do link';
    requestForm.hidden = false;
}

bindRecoveryForm(requestForm, async ({ email }) => {
    if (demo) {
        requestForm.reset();
        requestForm.hidden = true;
        title.textContent = 'Link de recuperação simulado';
        description.textContent = 'Na recuperação real, o link chegaria à caixa de entrada.';
        simulateLink.hidden = false;
        simulateLink.focus();
        return;
    }
    const result = await recoveryApi('recuperar-senha', { email });
    message.textContent = result.mensagem;
});

simulateLink.addEventListener('click', () => {
    simulateLink.hidden = true;
    showResetForm();
    requestAgain.textContent = 'Recomeçar demonstração';
    resetForm.querySelector('button').textContent = 'Simular troca de senha';
    title.focus();
});

bindRecoveryForm(resetForm, async ({ senha, confirmacao }) => {
    if (senha !== confirmacao) {
        resetForm.elements.confirmacao.focus();
        throw new Error('As senhas precisam ser iguais.');
    }
    if (demo) {
        title.textContent = 'Simulação concluída';
        description.textContent = 'Você pode voltar ao login e continuar usando sua senha atual.';
    } else {
        const { tipo } = await recoveryApi('redefinir-senha', { token, senha });
        history.replaceState(null, '', location.pathname);
        title.textContent = 'Senha atualizada';
        description.textContent = 'Entre na sua conta com a nova senha.';
        loginFor(tipo);
        returnToLogin.textContent = 'Entrar na minha conta';
    }
    resetForm.reset();
    resetForm.hidden = true;
    requestAgain.hidden = true;
    title.focus();
});

initializeRecovery();
