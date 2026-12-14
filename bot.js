'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const token = process.env.BOT_TOKEN;
const stateKeyText = process.env.BOT_STATE_KEY;

if (!token) throw new Error('BOT_TOKEN nao foi configurado nos Secrets do GitHub.');
if (!stateKeyText) throw new Error('BOT_STATE_KEY nao foi configurado nos Secrets do GitHub.');

const stateDir = path.join(__dirname, 'state');
const offsetPath = path.join(stateDir, 'offset.json');
const sessionsPath = path.join(stateDir, 'sessions.enc');
const MAX_VIDEO_SIZE = 20 * 1024 * 1024;
const MAX_VIDEO_DURATION = 15 * 60;

fs.mkdirSync(stateDir, { recursive: true });

const stateKey = Buffer.from(stateKeyText, 'base64');
if (stateKey.length !== 32) {
  throw new Error('BOT_STATE_KEY precisa representar exatamente 32 bytes.');
}

function loadOffset() {
  try {
    const saved = JSON.parse(fs.readFileSync(offsetPath, 'utf8'));
    return Number.isSafeInteger(saved.offset) && saved.offset >= 0 ? saved.offset : 0;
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
  const clear = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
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
  fs.writeFileSync(sessionsPath, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
}

async function telegram(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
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

async function sendMessage(chatId, text, replyMarkup) {
  const body = { chat_id: chatId, text, disable_web_page_preview: true };
  if (replyMarkup) body.reply_markup = replyMarkup;
  await telegram('sendMessage', body);
}

async function showModeChoices(chatId) {
  await sendMessage(chatId, 'Qual tipo de conteúdo você quer preparar? Toque em uma das opções:', {
    keyboard: [
      [{ text: '🔴 Internacional' }],
      [{ text: '⚽ Futebol geral' }],
    ],
    resize_keyboard: true,
    one_time_keyboard: true,
    input_field_placeholder: 'Escolha uma categoria',
  });
}

function commandOf(text) {
  return String(text || '').trim().split(/\s+/)[0].toLowerCase().split('@')[0];
}

function isHttpUrl(text) {
  try {
    const url = new URL(String(text).trim());
    return (url.protocol === 'https:' || url.protocol === 'http:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function canonicalYouTubeUrl(text) {
  try {
    const url = new URL(String(text).trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    let host = url.hostname.toLowerCase();
    if (host.startsWith('www.')) host = host.slice(4);
    if (host.startsWith('m.')) host = host.slice(2);
    let videoId = null;
    if (host === 'youtu.be') {
      videoId = url.pathname.split('/').filter(Boolean)[0] || null;
    } else if (host === 'youtube.com') {
      const parts = url.pathname.split('/').filter(Boolean);
      if (url.pathname === '/watch') videoId = url.searchParams.get('v');
      else if (['shorts', 'embed', 'live'].includes(parts[0])) videoId = parts[1] || null;
    }
    if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
    return `https://www.youtube.com/watch?v=${videoId}`;
  } catch {
    return null;
  }
}

async function fetchYouTubeMetadata(canonicalUrl) {
  try {
    const endpoint = 'https://www.youtube.com/oembed?url=' + encodeURIComponent(canonicalUrl) + '&format=json';
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data || typeof data.title !== 'string') return null;
    return {
      title: data.title.slice(0, 300),
      author_name: typeof data.author_name === 'string' ? data.author_name.slice(0, 150) : 'Canal não informado',
    };
  } catch (error) {
    console.log('Consulta de metadados do YouTube indisponível: ' + String(error && error.message || error));
    return null;
  }
}

function getIncomingVideo(message) {
  if (message.video && message.video.file_id) {
    const video = message.video;
    return {
      fileId: video.file_id,
      fileName: 'video.mp4',
      mimeType: video.mime_type || 'video/mp4',
      fileSize: video.file_size || null,
      duration: video.duration || null,
    };
  }

  const doc = message.document;
  if (!doc || !doc.file_id) return null;
  const mimeType = String(doc.mime_type || '').toLowerCase();
  const fileName = String(doc.file_name || 'video');
  const looksLikeVideo = mimeType.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv)$/i.test(fileName);
  if (!looksLikeVideo) return null;

  return {
    fileId: doc.file_id,
    fileName,
    mimeType: mimeType || 'video',
    fileSize: doc.file_size || null,
    duration: null,
  };
}

async function runCommand(command, args, timeout = 120000) {
  return execFileAsync(command, args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 12 * 1024 * 1024,
    windowsHide: true,
  });
}

async function ensureFFmpeg() {
  try {
    await runCommand('ffmpeg', ['-version'], 10000);
    await runCommand('ffprobe', ['-version'], 10000);
    return;
  } catch {
    console.log('FFmpeg não encontrado. Instalando apenas nesta execução de análise...');
  }

  await runCommand('sudo', ['apt-get', 'update', '-qq'], 180000);
  await runCommand('sudo', ['apt-get', 'install', '-y', '-qq', 'ffmpeg'], 240000);
  await runCommand('ffmpeg', ['-version'], 10000);
  await runCommand('ffprobe', ['-version'], 10000);
}

async function downloadTelegramFile(fileId) {
  const file = await telegram('getFile', { file_id: fileId });
  if (!file.file_path) throw new Error('O Telegram não retornou o caminho do arquivo.');
  if (file.file_size && file.file_size > MAX_VIDEO_SIZE) {
    throw new Error('O vídeo ultrapassa o limite de 20 MB para download pela API padrão do Telegram.');
  }

  const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`Não consegui baixar o arquivo do Telegram (${response.status}).`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) throw new Error('O arquivo recebido está vazio.');
  if (buffer.length > MAX_VIDEO_SIZE) throw new Error('O vídeo ultrapassa o limite de 20 MB.');
  return buffer;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function getAudioLevels(inputPath) {
  const filter = 'aresample=16000,asetnsamples=n=16000:p=1,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level';
  const { stderr } = await runCommand('ffmpeg', [
    '-hide_banner', '-nostats', '-i', inputPath,
    '-vn', '-af', filter, '-f', 'null', '-',
  ], 180000);

  const levels = [];
  let currentTime = null;
  for (const line of stderr.split(/\r?\n/)) {
    const timeMatch = line.match(/pts_time:([0-9]+(?:\.[0-9]+)?)/);
    if (timeMatch) currentTime = Number(timeMatch[1]);
    const levelMatch = line.match(/lavfi\.astats\.Overall\.RMS_level=(-?(?:[0-9]+(?:\.[0-9]+)?|inf))/i);
    if (levelMatch && currentTime !== null) {
      const level = Number(levelMatch[1]);
      if (Number.isFinite(level)) levels.push({ time: currentTime, level });
    }
  }
  return levels;
}

async function getSceneChanges(inputPath) {
  const { stderr } = await runCommand('ffmpeg', [
    '-hide_banner', '-nostats', '-i', inputPath,
    '-vf', "select='gt(scene,0.30)',showinfo",
    '-an', '-f', 'null', '-',
  ], 180000);

  const times = [];
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.includes('Parsed_showinfo')) continue;
    const match = line.match(/pts_time:([0-9]+(?:\.[0-9]+)?)/);
    if (match) times.push(Number(match[1]));
  }
  return times;
}

function buildCandidates(audioLevels, sceneTimes, duration) {
  const events = [];

  if (audioLevels.length >= 3) {
    const baseline = median(audioLevels.map(item => item.level));
    const smooth = audioLevels.map((item, index) => {
      const neighbors = audioLevels.filter(other => Math.abs(other.time - item.time) <= 1.5);
      const average = neighbors.reduce((sum, other) => sum + other.level, 0) / neighbors.length;
      return { time: item.time, level: average, score: average - baseline };
    });

    for (let i = 0; i < smooth.length; i++) {
      const item = smooth[i];
      if (item.time < 2 || item.time > duration - 2 || item.score < 2.5) continue;
      const nearby = smooth.filter(other => Math.abs(other.time - item.time) <= 3.5);
      if (nearby.some(other => other.time !== item.time && other.level > item.level)) continue;
      events.push({ time: item.time, reason: 'pico de áudio', score: item.score + 2 });
    }
  }

  for (const time of sceneTimes) {
    if (time < 2 || time > duration - 2) continue;
    events.push({ time, reason: 'mudança visual', score: 2 });
  }

  events.sort((a, b) => b.score - a.score);
  const merged = [];
  for (const event of events) {
    const match = merged.find(item => Math.abs(item.time - event.time) <= 7);
    if (match) {
      if (!match.reasons.includes(event.reason)) match.reasons.push(event.reason);
      match.score = Math.max(match.score, event.score) + 0.5;
    } else {
      merged.push({ time: event.time, reasons: [event.reason], score: event.score });
    }
  }

  merged.sort((a, b) => b.score - a.score);
  const selected = [];
  for (const event of merged) {
    if (selected.every(item => Math.abs(item.time - event.time) >= 14)) {
      selected.push(event);
    }
    if (selected.length >= 5) break;
  }

  return selected
    .sort((a, b) => a.time - b.time)
    .map(event => ({
      time: event.time,
      start: Math.max(0, event.time - 12),
      end: Math.min(duration, event.time + 18),
      reason: event.reasons.join(' + '),
    }));
}

function formatTime(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

async function analyzeVideoBuffer(buffer, originalName) {
  await ensureFFmpeg();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'futclipsai-'));
  const ext = path.extname(originalName || '').toLowerCase();
  const safeExt = ['.mp4', '.mov', '.m4v', '.webm', '.mkv'].includes(ext) ? ext : '.mp4';
  const inputPath = path.join(tempDir, `input${safeExt}`);

  try {
    fs.writeFileSync(inputPath, buffer, { mode: 0o600 });
    const probeResult = await runCommand('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=codec_type,duration',
      '-of', 'json', inputPath,
    ], 30000);
    const probe = JSON.parse(probeResult.stdout);
    const streams = Array.isArray(probe.streams) ? probe.streams : [];
    if (!streams.some(stream => stream.codec_type === 'video')) {
      throw new Error('O arquivo não contém uma faixa de vídeo reconhecível.');
    }

    const duration = Number(probe.format && probe.format.duration) ||
      Number((streams.find(stream => stream.codec_type === 'video') || {}).duration) || 0;
    if (!duration || !Number.isFinite(duration)) {
      throw new Error('Não consegui identificar a duração do vídeo.');
    }
    if (duration > MAX_VIDEO_DURATION) {
      throw new Error('Para esta primeira versão, envie um vídeo de até 15 minutos.');
    }

    const hasAudio = streams.some(stream => stream.codec_type === 'audio');
    let audioLevels = [];
    let sceneTimes = [];

    if (hasAudio) {
      try {
        audioLevels = await getAudioLevels(inputPath);
      } catch (error) {
        console.log('A análise de áudio não foi concluída: ' + String(error && error.message || error));
      }
    }

    try {
      sceneTimes = await getSceneChanges(inputPath);
    } catch (error) {
      console.log('A detecção de mudanças visuais não foi concluída: ' + String(error && error.message || error));
    }

    return {
      duration,
      hasAudio,
      audioSamples: audioLevels.length,
      sceneChanges: sceneTimes.length,
      candidates: buildCandidates(audioLevels, sceneTimes, duration),
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function selectedMode(text) {
  const normalized = String(text || '').replace(/^[^\p{L}\p{N}]+/u, '').trim().toLowerCase();
  if (normalized === 'internacional') return 'inter';
  if (normalized === 'futebol geral') return 'geral';
  return null;
}

async function acceptMode(chatId, mode, session) {
  session.mode = mode;
  session.stage = 'awaiting_link';
  await sendMessage(chatId, [
    `✅ Categoria selecionada: ${mode === 'inter' ? 'Internacional' : 'Futebol geral'}.`,
    '',
    'Você pode enviar um link para registrar o vídeo.',
    'Para analisar possíveis momentos, anexe aqui o arquivo de vídeo autorizado (até 20 MB e 15 minutos).',
    '',
    'Para cancelar, envie /cancelar.',
  ].join('\n'), { remove_keyboard: true });
}

async function processVideoAttachment(message, attachment, session) {
  const chatId = message.chat.id;
  if (attachment.fileSize && attachment.fileSize > MAX_VIDEO_SIZE) {
    await sendMessage(chatId, '⚠️ O arquivo ultrapassa 20 MB. A API padrão do Telegram permite que o bot baixe arquivos de até 20 MB. Envie uma versão menor.');
    return false;
  }

  const previousStage = session.stage;
  session.stage = 'processing_video';
  await sendMessage(chatId, '📥 Vídeo recebido. Vou analisar o áudio e as mudanças de cena para sugerir trechos que merecem revisão.');

  try {
    const buffer = await downloadTelegramFile(attachment.fileId);
    const analysis = await analyzeVideoBuffer(buffer, attachment.fileName);
    session.stage = 'analysis_completed';
    session.videoAnalysis = {
      analyzedAt: new Date().toISOString(),
      duration: analysis.duration,
      hasAudio: analysis.hasAudio,
      audioSamples: analysis.audioSamples,
      sceneChanges: analysis.sceneChanges,
      candidates: analysis.candidates,
    };

    const lines = [
      '✅ ANÁLISE TÉCNICA CONCLUÍDA!',
      '',
      `⏱ Duração: ${formatTime(analysis.duration)}`,
      `🔊 Amostras de áudio: ${analysis.audioSamples}`,
      `🎬 Mudanças de cena detectadas: ${analysis.sceneChanges}`,
      '',
    ];

    if (analysis.candidates.length) {
      lines.push('📍 Trechos sugeridos para revisar:');
      lines.push('');
      analysis.candidates.forEach((item, index) => {
        lines.push(`${index + 1}. ${formatTime(item.start)}–${formatTime(item.end)} — ${item.reason}`);
      });
    } else {
      lines.push('Não encontrei picos de áudio ou mudanças de cena que se destacassem neste arquivo. Isso não significa que não existam bons lances; apenas não apareceram sinais técnicos claros.');
    }

    lines.push('');
    lines.push('⚠️ Esta primeira análise usa intensidade do áudio e mudanças visuais. Ela não reconhece sozinha gols, dribles ou defesas. Confira os trechos antes de escolher os cortes.');
    lines.push('O arquivo temporário foi apagado após a análise.');
    lines.push('');
    lines.push('Para preparar outro vídeo, envie /novo.');

    await sendMessage(chatId, lines.join('\n'));
    return true;
  } catch (error) {
    session.stage = previousStage;
    await sendMessage(chatId, '⚠️ Não consegui analisar esse arquivo: ' + String(error && error.message || error) + '\n\nVocê pode tentar outro vídeo.');
    return false;
  }
}

async function handleMessage(message, sessions) {
  if (!message.chat || message.chat.type !== 'private') return false;

  const text = String(message.text || '').trim();
  const attachment = getIncomingVideo(message);
  if (!text && !attachment) return false;

  const chatId = String(message.chat.id);
  const command = text ? commandOf(text) : '';

  if (command === '/start') {
    await sendMessage(message.chat.id, [
      '⚽ Olá! Bem-vindo ao FutClips AI!',
      '',
      'Use /novo para iniciar um pedido.',
      'Você pode registrar links e enviar arquivos de vídeo autorizados para uma análise técnica inicial.',
    ].join('\n'));
    return false;
  }

  if (command === '/help') {
    await sendMessage(message.chat.id, [
      '⚽ Como usar o FutClips AI',
      '',
      '/novo — iniciar um corte',
      '/modo — escolher Internacional ou futebol geral',
      '/cancelar — cancelar o pedido atual',
      '/help — ver os comandos',
      '',
      'Para a análise técnica, anexe um arquivo de vídeo autorizado de até 20 MB e 15 minutos.',
    ].join('\n'));
    return false;
  }

  if (command === '/novo') {
    sessions[chatId] = { stage: 'choosing_mode', createdAt: new Date().toISOString() };
    await showModeChoices(message.chat.id);
    return true;
  }

  if (command === '/modo') {
    const current = sessions[chatId] || {};
    sessions[chatId] = { ...current, stage: 'choosing_mode' };
    await showModeChoices(message.chat.id);
    return true;
  }

  if (command === '/cancelar') {
    if (sessions[chatId]) {
      delete sessions[chatId];
      await sendMessage(message.chat.id, 'Pedido cancelado. Quando quiser começar novamente, envie /novo.', { remove_keyboard: true });
      return true;
    }
    await sendMessage(message.chat.id, 'Não há nenhum pedido em andamento. Envie /novo para começar.');
    return false;
  }

  const session = sessions[chatId];

  if (attachment) {
    if (!session || !['awaiting_link', 'link_received'].includes(session.stage)) {
      await sendMessage(message.chat.id, 'Para analisar um vídeo, primeiro envie /novo e escolha a categoria.');
      return false;
    }
    return processVideoAttachment(message, attachment, session);
  }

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
      await sendMessage(message.chat.id, 'Envie um link começando com https:// ou http://, ou anexe um arquivo de vídeo para análise. Para cancelar, use /cancelar.');
      return false;
    }

    const youtubeUrl = canonicalYouTubeUrl(text);
    const metadata = youtubeUrl ? await fetchYouTubeMetadata(youtubeUrl) : null;
    session.link = text;
    session.platform = youtubeUrl ? 'youtube' : 'external';
    session.video = metadata ? { title: metadata.title, channel: metadata.author_name } : null;
    session.stage = 'link_received';
    session.receivedAt = new Date().toISOString();

    const lines = [
      '✅ Link recebido e guardado!',
      '',
      `Categoria: ${session.mode === 'inter' ? 'Internacional' : 'Futebol geral'}`,
    ];
    if (metadata) {
      lines.push('🎬 Vídeo: ' + metadata.title);
      lines.push('📺 Canal: ' + metadata.author_name);
    } else if (youtubeUrl) {
      lines.push('Não consegui consultar os dados públicos deste vídeo.');
    } else {
      lines.push('Plataforma: link externo.');
    }
    lines.push('');
    lines.push('Para analisar possíveis momentos, anexe também o arquivo de vídeo autorizado aqui no Telegram (até 20 MB e 15 minutos). O link sozinho fornece apenas os dados públicos, como título e canal.');
    await sendMessage(message.chat.id, lines.join('\n'));
    return true;
  }

  if (session && session.stage === 'link_received') {
    await sendMessage(message.chat.id, 'Seu link já foi registrado. Anexe o arquivo de vídeo autorizado para iniciar a análise, ou envie /novo para outro pedido.');
    return false;
  }

  if (session && session.stage === 'analysis_completed') {
    await sendMessage(message.chat.id, 'A análise deste pedido já foi concluída. Envie /novo para preparar outro vídeo.');
    return false;
  }

  if (session && session.stage === 'processing_video') {
    await sendMessage(message.chat.id, 'O vídeo deste pedido está sendo processado. Aguarde a mensagem com o resultado.');
    return false;
  }

  if (isHttpUrl(text)) {
    await sendMessage(message.chat.id, 'Recebi o endereço. Primeiro envie /novo e escolha a categoria para registrar o pedido.');
    return false;
  }

  await sendMessage(message.chat.id, 'Não entendi essa mensagem. Envie /novo para começar ou /help para ver os comandos.');
  return false;
}

async function handleCallback(callback, sessions) {
  try {
    await telegram('answerCallbackQuery', { callback_query_id: callback.id });
  } catch (error) {
    const message = String(error && error.message || error);
    if (!message.toLowerCase().includes('query is too old')) throw error;
    console.log('Callback antigo: confirmação visual expirada; processando a escolha mesmo assim.');
  }

  if (!callback.message || !callback.message.chat || callback.message.chat.type !== 'private') return false;
  const chatId = String(callback.message.chat.id);
  const session = sessions[chatId];
  if (!session || session.stage !== 'choosing_mode') {
    await sendMessage(callback.message.chat.id, 'Essa escolha expirou. Envie /novo para começar novamente.');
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
      sessionsChanged = (await handleCallback(update.callback_query, sessions)) || sessionsChanged;
    } else if (update.message) {
      sessionsChanged = (await handleMessage(update.message, sessions)) || sessionsChanged;
    }
    nextOffset = update.update_id + 1;
  }

  if (sessionsChanged) saveSessions(sessions);
  fs.writeFileSync(offsetPath, JSON.stringify({ offset: nextOffset }, null, 2) + '\n', 'utf8');
  console.log(`Verificacao concluida. Atualizacoes processadas: ${updates.length}.`);
}

main().catch(error => {
  console.error(error.message || error);
  process.exitCode = 1;
});
