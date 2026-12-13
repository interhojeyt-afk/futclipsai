
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const token = process.env.BOT_TOKEN;
const stateKeyText = process.env.BOT_STATE_KEY;

if (!token) {
  throw new Error('BOT_TOKEN nao foi configurado nos Secrets do GitHub.');
}

if (!stateKeyText) {
  throw new Error('BOT_STATE_KEY nao foi configurado nos Secrets do GitHub.');
}

const stateDir = path.join(__dirname, 'state');
const offsetPath = path.join(stateDir, 'offset.json');
const sessionsPath = path.join(stateDir, 'sessions.enc');

fs.mkdirSync(stateDir, { recursive: true });

const stateKey = Buffer.from(stateKeyText, 'base64');

if (stateKey.length !== 32) {
  throw new Error('BOT_STATE_KEY precisa representar exatamente 32 bytes.');
}

function loadOffset() {
  try {
    const saved = JSON.parse(fs.readFileSync(offsetPath, 'utf8'));
    return Number.isSafeInteger(saved.offset) && saved.offset >= 0
      ? saved.offset
      : 0;
  } catch {
    return 0;
  }
}

function loadSessions() {
  if (!fs.existsSync(sessionsPath)) return {};

  const saved = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
  const iv = Buffer.from(saved.iv, 'base64');
  const tag = Buffer.from(saved.tag, 'base64');
  const data = Buffer.from(saved.data, 'base64');

  const decipher = crypto.createDecipheriv('aes-256-gcm', stateKey, iv);
  decipher.setAuthTag(tag);

  const clear = Buffer.concat([
    decipher.update(data),
    decipher.final(),
  ]).toString('utf8');

  return JSON.parse(clear);
}

function saveSessions(sessions) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', stateKey, iv);

  const data = Buffer.concat([
    cipher.update(JSON.stringify(sessions), 'utf8'),
    cipher.final(),
  ]);

  const payload = {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };

  fs.writeFileSync(
    sessionsPath,
    JSON.stringify(payload, null, 2) + '\n',
    { mode: 0o600 }
  );
}

async function telegram(method, body) {
  const response = await fetch(
    `https://api.telegram.org/bot${token}/${method}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }
  );

  let result;

  try {
    result = await response.json();
  } catch {
    throw new Error(
      `Telegram retornou uma resposta que nao e JSON (${response.status}).`
    );
  }

  if (!response.ok || !result.ok) {
    throw new Error(
      `Telegram API ${method}: ${result.description || response.statusText}`
    );
  }

  return result.result;
}

async function sendMessage(chatId, text, replyMarkup) {
  const body = {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
  };

  if (replyMarkup) body.reply_markup = replyMarkup;

  await telegram('sendMessage', body);
}

async function showModeChoices(chatId) {
  await sendMessage(
    chatId,
    'Qual tipo de conteúdo você quer preparar? Toque em uma das opções:',
    {
      keyboard: [
        [{ text: '🔴 Internacional' }],
        [{ text: '⚽ Futebol geral' }],
      ],
      resize_keyboard: true,
      one_time_keyboard: true,
      input_field_placeholder: 'Escolha uma categoria',
    }
  );
}

function commandOf(text) {
  return String(text || '')
    .trim()
    .split(/\s+/)[0]
    .toLowerCase()
    .split('@')[0];
}

function isHttpUrl(text) {
  try {
    const url = new URL(String(text).trim());

    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      Boolean(url.hostname)
    );
  } catch {
    return false;
  }
}

// Identifica links comuns do YouTube e transforma em uma URL padronizada.
function canonicalYouTubeUrl(text) {
  try {
    const url = new URL(String(text).trim());

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return null;
    }

    let host = url.hostname.toLowerCase();

    if (host.startsWith('www.')) {
      host = host.slice(4);
    }

    if (host.startsWith('m.')) {
      host = host.slice(2);
    }

    let videoId = null;

    if (host === 'youtu.be') {
      videoId = url.pathname.split('/').filter(Boolean)[0] || null;
    } else if (host === 'youtube.com') {
      const parts = url.pathname.split('/').filter(Boolean);

      if (url.pathname === '/watch') {
        videoId = url.searchParams.get('v');
      } else if (
        parts[0] === 'shorts' ||
        parts[0] === 'embed' ||
        parts[0] === 'live'
      ) {
        videoId = parts[1] || null;
      }
    }

    if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      return null;
    }

    return `https://www.youtube.com/watch?v=${videoId}`;
  } catch {
    return null;
  }
}

// Consulta os dados públicos do vídeo pelo serviço oEmbed do YouTube.
async function fetchYouTubeMetadata(canonicalUrl) {
  try {
    const endpoint =
      'https://www.youtube.com/oembed?url=' +
      encodeURIComponent(canonicalUrl) +
      '&format=json';

    const response = await fetch(endpoint, {
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) return null;

    const data = await response.json();

    if (!data || typeof data.title !== 'string') {
      return null;
    }

    return {
      title: data.title.slice(0, 300),
      author_name:
        typeof data.author_name === 'string'
          ? data.author_name.slice(0, 150)
          : 'Canal não informado',
    };
  } catch (error) {
    console.log(
      'Não foi possível consultar os dados públicos do YouTube: ' +
      String(error && error.message || error)
    );

    return null;
  }
}

function selectedMode(text) {
  const normalized = String(text || '')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .trim()
    .toLowerCase();

  if (normalized === 'internacional') return 'inter';
  if (normalized === 'futebol geral') return 'geral';

  return null;
}

async function acceptMode(chatId, mode, session) {
  session.mode = mode;
  session.stage = 'awaiting_link';

  await sendMessage(
    chatId,
    [
      `✅ Categoria selecionada: ${mode === 'inter' ? 'Internacional' : 'Futebol geral'}.`,
      '',
      'Agora envie o link do vídeo que você tem autorização para utilizar e processar.',
      '',
      'Para cancelar, envie /cancelar.',
    ].join('\n'),
    { remove_keyboard: true }
  );
}

async function handleMessage(message, sessions) {
  if (
    !message.chat ||
    message.chat.type !== 'private' ||
    !message.text
  ) {
    return false;
  }

  const chatId = String(message.chat.id);
  const text = message.text.trim();
  const command = commandOf(text);

  if (command === '/start') {
    await sendMessage(
      message.chat.id,
      [
        '⚽ Olá! Bem-vindo ao FutClips AI!',
        '',
        'Sua central para preparar cortes de futebol.',
        '',
        'Use /novo para iniciar: você escolhe o tipo de conteúdo e depois envia um link de vídeo autorizado.',
        '',
        'Nesta etapa, o bot consegue receber links e consultar informações públicas de vídeos do YouTube.',
        'A análise dos momentos e a edição serão conectadas nas próximas etapas.',
      ].join('\n')
    );

    return false;
  }

  if (command === '/help') {
    await sendMessage(
      message.chat.id,
      [
        '⚽ Como usar o FutClips AI',
        '',
        '/novo — iniciar um corte',
        '/modo — escolher Internacional ou futebol geral',
        '/cancelar — cancelar o pedido atual',
        '/help — ver os comandos',
        '',
        'Envie apenas links de vídeos que você tenha autorização para utilizar e processar.',
      ].join('\n')
    );

    return false;
  }

  if (command === '/novo') {
    sessions[chatId] = {
      stage: 'choosing_mode',
      createdAt: new Date().toISOString(),
    };

    await showModeChoices(message.chat.id);
    return true;
  }

  if (command === '/modo') {
    const current = sessions[chatId] || {};

    sessions[chatId] = {
      ...current,
      stage: 'choosing_mode',
    };

    await showModeChoices(message.chat.id);
    return true;
  }

  if (command === '/cancelar') {
    if (sessions[chatId]) {
      delete sessions[chatId];

      await sendMessage(
        message.chat.id,
        'Pedido cancelado. Quando quiser começar novamente, envie /novo.',
        { remove_keyboard: true }
      );

      return true;
    }

    await sendMessage(
      message.chat.id,
      'Não há nenhum pedido em andamento. Envie /novo para começar.'
    );

    return false;
  }

  const session = sessions[chatId];

  if (session && session.stage === 'choosing_mode') {
    const mode = selectedMode(text);

    if (!mode) {
      await showModeChoices(message.chat.id);
      return false;
    }

    await acceptMode(message.chat.id, mode, session);
    return true;
  }

  if (session && session.stage === 'awaiting_link') {
    if (!isHttpUrl(text)) {
      await sendMessage(
        message.chat.id,
        'Esse link não parece válido. Envie um endereço começando com https:// ou http://. Para cancelar, use /cancelar.'
      );

      return false;
    }

    const youtubeUrl = canonicalYouTubeUrl(text);
    const videoMetadata = youtubeUrl
      ? await fetchYouTubeMetadata(youtubeUrl)
      : null;

    session.link = text;
    session.platform = youtubeUrl ? 'youtube' : 'external';

    session.video = videoMetadata
      ? {
          title: videoMetadata.title,
          channel: videoMetadata.author_name,
        }
      : null;

    session.stage = 'link_received';
    session.receivedAt = new Date().toISOString();

    const confirmation = [
      '✅ Link recebido e guardado!',
      '',
      'Categoria: ' +
        (session.mode === 'inter' ? 'Internacional' : 'Futebol geral'),
    ];

    if (videoMetadata) {
      confirmation.push('🎬 Vídeo: ' + videoMetadata.title);
      confirmation.push('📺 Canal: ' + videoMetadata.author_name);
    } else if (youtubeUrl) {
      confirmation.push(
        'Não consegui consultar os dados públicos deste vídeo. Ele pode estar privado, indisponível ou sem incorporação liberada.'
      );
    } else {
      confirmation.push(
        'Plataforma: link externo. A identificação automática ainda não está disponível.'
      );
    }

    confirmation.push('');
    confirmation.push(
      'O link está registrado. A análise dos lances e a edição dos cortes serão conectadas em uma próxima etapa.'
    );
    confirmation.push('');
    confirmation.push('Para criar outro pedido, envie /novo.');

    await sendMessage(
      message.chat.id,
      confirmation.join('\n')
    );

    return true;
  }

  if (isHttpUrl(text)) {
    await sendMessage(
      message.chat.id,
      'Recebi o endereço. Para organizar o pedido, primeiro envie /novo, escolha a categoria e depois mande o link.'
    );

    return false;
  }

  if (session && session.stage === 'link_received') {
    await sendMessage(
      message.chat.id,
      'Seu link já foi registrado. Para iniciar outro corte, envie /novo.'
    );

    return false;
  }

  await sendMessage(
    message.chat.id,
    'Não entendi essa mensagem. Envie /novo para começar ou /help para ver os comandos.'
  );

  return false;
}

async function handleCallback(callback, sessions) {
  try {
    await telegram('answerCallbackQuery', {
      callback_query_id: callback.id,
    });
  } catch (error) {
    const message = String(error && error.message || error);

    if (!message.toLowerCase().includes('query is too old')) {
      throw error;
    }

    console.log(
      'Callback antigo: confirmação visual expirada; processando a escolha mesmo assim.'
    );
  }

  if (
    !callback.message ||
    !callback.message.chat ||
    callback.message.chat.type !== 'private'
  ) {
    return false;
  }

  const chatId = String(callback.message.chat.id);
  const session = sessions[chatId];

  if (!session || session.stage !== 'choosing_mode') {
    await sendMessage(
      callback.message.chat.id,
      'Essa escolha expirou. Envie /novo para começar novamente.'
    );

    return false;
  }

  if (callback.data === 'mode:inter') {
    await acceptMode(callback.message.chat.id, 'inter', session);
    return true;
  }

  if (callback.data === 'mode:geral') {
    await acceptMode(callback.message.chat.id, 'geral', session);
    return true;
  }

  return false;
}

async function main() {
  const offset = loadOffset();
  const sessions = loadSessions();

  const updates = await telegram('getUpdates', {
    offset,
    timeout: 0,
    allowed_updates: ['message', 'callback_query'],
  });

  let nextOffset = offset;
  let sessionsChanged = false;

  for (const update of updates) {
    if (update.callback_query) {
      sessionsChanged =
        (await handleCallback(update.callback_query, sessions)) ||
        sessionsChanged;
    } else if (update.message) {
      sessionsChanged =
        (await handleMessage(update.message, sessions)) ||
        sessionsChanged;
    }

    nextOffset = update.update_id + 1;
  }

  if (sessionsChanged) {
    saveSessions(sessions);
  }

  fs.writeFileSync(
    offsetPath,
    JSON.stringify({ offset: nextOffset }, null, 2) + '\n',
    'utf8'
  );

  console.log(
    `Verificacao concluida. Atualizacoes processadas: ${updates.length}.`
  );
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
