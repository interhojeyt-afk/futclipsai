'use strict';

const fs = require('node:fs');
const path = require('node:path');

const token = process.env.BOT_TOKEN;
if (!token) {
  throw new Error('BOT_TOKEN nao foi configurado nos Secrets do GitHub.');
}

const statePath = path.join(__dirname, 'state', 'offset.json');
fs.mkdirSync(path.dirname(statePath), { recursive: true });

function loadOffset() {
  try {
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return Number.isSafeInteger(saved.offset) && saved.offset >= 0 ? saved.offset : 0;
  } catch {
    return 0;
  }
}

async function telegram(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`Telegram retornou uma resposta que nao e JSON (${response.status}).`);
  }

  if (!response.ok || !result.ok) {
    throw new Error(`Telegram API ${method}: ${result.description || response.statusText}`);
  }
  return result.result;
}

function makeReply(message) {
  const text = String(message.text || '').trim();
  const command = text.split(/\s+/)[0].toLowerCase().split('@')[0];

  if (command === '/start') {
    return [
      '⚽ Olá! Bem-vindo ao FutClips AI!',
      '',
      'Aqui será sua central de criação de cortes de futebol.',
      '',
      'Você poderá enviar um link, analisar momentos e escolher o trecho que deseja transformar em vídeo.',
      '',
      'Estamos configurando o sistema. Por enquanto, a análise e a edição ainda não estão ativas.',
      '',
      'Toque em “Abrir aplicativo” para acessar a interface.'
    ].join('\n');
  }

  if (command === '/help') {
    return [
      '⚽ Como usar o FutClips AI',
      '',
      '/start — iniciar o bot',
      '/novo — começar um novo corte (em desenvolvimento)',
      '/modo — escolher Internacional ou futebol geral (em desenvolvimento)',
      '/cancelar — cancelar a operação atual (em desenvolvimento)',
      '',
      'A análise e a edição ainda estão sendo construídas.'
    ].join('\n');
  }

  if (command === '/novo') {
    return 'O fluxo de criação de cortes está sendo desenvolvido. Em breve você poderá enviar um link por aqui.';
  }

  if (command === '/modo') {
    return 'Os modos Internacional e Futebol geral estarão disponíveis quando conectarmos a análise dos vídeos.';
  }

  if (command === '/cancelar') {
    return 'Não há nenhuma operação ativa para cancelar neste momento.';
  }

  if (/https?:\/\//i.test(text)) {
    return 'Recebi seu link! ⚽\n\nA análise automática ainda não está conectada. Por enquanto, estamos testando o recebimento de mensagens.';
  }

  return 'Recebi sua mensagem! ⚽\n\nPor enquanto, use /help para ver os comandos disponíveis.';
}

async function main() {
  let offset = loadOffset();
  const updates = await telegram('getUpdates', {
    offset,
    timeout: 0,
    allowed_updates: ['message'],
  });

  for (const update of updates) {
    try {
      const message = update.message;
      if (message && message.chat && message.chat.type === 'private' && message.text) {
        const reply = makeReply(message);
        await telegram('sendMessage', {
          chat_id: message.chat.id,
          text: reply,
          disable_web_page_preview: true,
        });
      }
    } finally {
      offset = update.update_id + 1;
    }
  }

  fs.writeFileSync(statePath, JSON.stringify({ offset }, null, 2) + '\n', 'utf8');
  console.log(`Verificacao concluida. Atualizacoes processadas: ${updates.length}.`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
