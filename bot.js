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
const WHISPER_TIMEOUT = 20 * 60 * 1000;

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

function splitTelegramText(text, limit = 3500) {
  const chunks = [];
  let current = '';

  for (const originalLine of String(text || '').split('\n')) {
    let line = originalLine;

    while (line.length > limit) {
      const available = current ? limit - current.length - 1 : limit;
      if (available > 0) {
        current += (current ? '\n' : '') + line.slice(0, available);
        line = line.slice(available);
      }
      if (current) chunks.push(current);
      current = '';
    }

    const next = current ? current + '\n' + line : line;
    if (next.length > limit) {
      if (current) chunks.push(current);
      current = line;
    } else {
      current = next;
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

async function sendLongMessage(chatId, text) {
  for (const chunk of splitTelegramText(text)) {
    await sendMessage(chatId, chunk);
  }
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
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
}

async function ensureFFmpeg() {
  try {
    await runCommand('ffmpeg', ['-version'], 10000);
    await runCommand('ffprobe', ['-version'], 10000);
    return;
  } catch {
    console.log('FFmpeg não encontrado. Tentando instalar nesta execução...');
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

async function transcribeWithFasterWhisper(inputPath) {
  const scriptPath = path.join(__dirname, 'transcribe.py');
  if (!fs.existsSync(scriptPath)) {
    throw new Error('O arquivo transcribe.py não foi encontrado no repositório.');
  }
  const { stdout } = await runCommand('python', [scriptPath, inputPath], WHISPER_TIMEOUT);
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error('O Faster-Whisper não retornou um resultado JSON válido.');
  }
  if (!result || !Array.isArray(result.segments)) {
    throw new Error('O resultado da transcrição está incompleto.');
  }
  return result;
}

function normalizeSpeech(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ç/g, 'c')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLikelyAdvertisement(text) {
  const clean = normalizeSpeech(text);
  const directAdSignals = [
    /\bpubli\b/,
    /\bpublicidade\b/,
    /\bconteudo patrocinado\b/,
    /\bpatrocinad[oa]\b/,
    /\buse (?:o )?meu cupom\b/,
    /\bcupom(?: de desconto)?\b/,
    /\blink (?:esta|ta|fica) na descricao\b/,
    /\bfrete gratis\b/,
    /\bcompre agora\b/,
    /\baproveite (?:a )?(?:oferta|promocao)\b/,
    /\bacesse (?:o )?(?:site|link)\b/,
  ];
  return directAdSignals.some(pattern => pattern.test(clean));
}

function scoreHookWindow(text, openingText) {
  const clean = normalizeSpeech(text);
  const opening = normalizeSpeech(openingText);
  let score = 0;
  const reasons = [];

  const rules = [
    {
      pattern: /\b(por que|como assim|o que aconteceu|o que esta acontecendo|voce sabia|ja percebeu|quer saber|qual e o motivo)\b/,
      points: 3,
      reason: 'pergunta que desperta curiosidade',
    },
    {
      pattern: /\b(a verdade e|vou te explicar|vou te contar|olha o que|o que ninguem|pouca gente sabe|o motivo e|entenda por que|presta atencao)\b/,
      points: 3,
      reason: 'promessa de explicação ou revelação',
    },
    {
      pattern: /\b(mas|so que|na verdade|por outro lado|ao contrario|apesar disso|enquanto isso)\b/,
      points: 2,
      reason: 'contraste ou mudança de argumento',
    },
    {
      pattern: /\b(absurdo|inacreditavel|surreal|historico|vergonha|vergonhoso|impressionante|ninguem fala|todo mundo|nunca|jamais)\b/,
      points: 2,
      reason: 'afirmação forte',
    },
    {
      pattern: /\b(foi ai que|ate que|naquele momento|o que aconteceu depois|a partir dali|quando tudo comecou)\b/,
      points: 2,
      reason: 'construção de história',
    },
    {
      pattern: /\b(eu acho|na minha opiniao|eu vou te falar|pra mim|para mim)\b/,
      points: 1,
      reason: 'opinião apresentada diretamente',
    },
  ];

  for (const rule of rules) {
    if (rule.pattern.test(clean)) {
      score += rule.points;
      reasons.push(rule.reason);
    }
  }

  if (/[?]/.test(text)) {
    score += 1.5;
    if (!reasons.includes('pergunta direta')) reasons.push('pergunta direta');
  }

  if (rules.slice(0, 2).some(rule => rule.pattern.test(opening))) {
    score += 2;
    reasons.push('gancho aparece logo no começo');
  }

  const wordCount = clean.split(/\s+/).filter(Boolean).length;
  if (wordCount >= 25 && wordCount <= 110) score += 1;
  if (/[.!?…]$/.test(String(text || '').trim())) score += 0.5;

  const isAd = isLikelyAdvertisement(clean);
  if (isAd) {
    score -= 12;
    reasons.unshift('possível trecho de publicidade — descartado da seleção');
  }

  if (!reasons.length) reasons.push('fala contínua para revisão manual');
  return { score, reasons, isAd };
}

function buildHookCandidates(transcriptSegments, duration) {
  const segments = (Array.isArray(transcriptSegments) ? transcriptSegments : [])
    .filter(segment => {
      return String(segment.text || '').trim() &&
        Number.isFinite(Number(segment.start)) &&
        Number.isFinite(Number(segment.end)) &&
        Number(segment.end) > Number(segment.start);
    })
    .sort((a, b) => Number(a.start) - Number(b.start));

  if (!segments.length) return [];

  const windows = [];
  for (let i = 0; i < segments.length; i++) {
    const first = segments[i];
    let lastIndex = i;

    while (
      lastIndex + 1 < segments.length &&
      Number(segments[lastIndex + 1].end) - Number(first.start) <= 30
    ) {
      lastIndex++;
    }

    const last = segments[lastIndex];
    const rawDuration = Number(last.end) - Number(first.start);
    if (rawDuration < 12) continue;

    const selectedSegments = segments.slice(i, lastIndex + 1);
    const text = selectedSegments.map(item => String(item.text || '').trim()).join(' ').trim();
    if (text.length < 45) continue;

    const openingText = selectedSegments
      .filter(item => Number(item.start) <= Number(first.start) + 8)
      .map(item => String(item.text || '').trim())
      .join(' ');
    const evaluation = scoreHookWindow(text, openingText);

    // Publicidade permanece na transcrição integral, mas não vira sugestão de corte.
    if (evaluation.isAd) continue;

    const start = Math.max(0, Number(first.start) - 1.0);
    const end = Math.min(Number(duration), Number(last.end) + 1.5);
    if (end - start < 10) continue;

    windows.push({
      start,
      end,
      time: (start + end) / 2,
      score: evaluation.score,
      reason: evaluation.reasons.slice(0, 3).join('; '),
      quote: text.slice(0, 260),
    });
  }

  windows.sort((a, b) => b.score - a.score);
  const selected = [];

  for (const candidate of windows) {
    const overlapsTooMuch = selected.some(existing => {
      const overlap = Math.max(
        0,
        Math.min(candidate.end, existing.end) - Math.max(candidate.start, existing.start)
      );
      const shorter = Math.min(candidate.end - candidate.start, existing.end - existing.start);
      return shorter > 0 && overlap / shorter > 0.35;
    });

    if (!overlapsTooMuch) selected.push(candidate);
    if (selected.length >= 5) break;
  }

  return selected.sort((a, b) => a.start - b.start);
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
      throw new Error('Para esta versão, envie um vídeo de até 15 minutos.');
    }

    const hasAudio = streams.some(stream => stream.codec_type === 'audio');
    let transcription = { language: null, language_probability: 0, segments: [], error: null };

    if (hasAudio) {
      try {
        transcription = await transcribeWithFasterWhisper(inputPath);
      } catch (error) {
        transcription.error = String(error && error.message || error).slice(0, 500);
        console.log('A transcrição Faster-Whisper não foi concluída: ' + transcription.error);
      }
    }

    const transcriptSegments = Array.isArray(transcription.segments) ? transcription.segments : [];
    return {
      duration,
      hasAudio,
      transcription,
      candidates: buildHookCandidates(transcriptSegments, duration),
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
    'Para transcrever e analisar, anexe aqui o arquivo de vídeo autorizado (até 20 MB e 15 minutos).',
    '',
    'Para cancelar, envie /cancelar.',
  ].join('\n'), { remove_keyboard: true });
}

async function processVideoAttachment(message, attachment, session) {
  const chatId = message.chat.id;
  if (attachment.fileSize && attachment.fileSize > MAX_VIDEO_SIZE) {
    await sendMessage(chatId, '⚠️ O arquivo ultrapassa 20 MB. Envie uma versão menor.');
    return false;
  }

  const previousStage = session.stage;
  session.stage = 'processing_video';
  await sendMessage(chatId, '📥 Vídeo recebido. Primeiro vou transcrever toda a fala, incluindo a publicidade inicial. Depois vou avaliar o texto para encontrar possíveis ganchos.');

  try {
    const buffer = await downloadTelegramFile(attachment.fileId);
    const analysis = await analyzeVideoBuffer(buffer, attachment.fileName);
    const transcriptSegments = Array.isArray(analysis.transcription.segments)
      ? analysis.transcription.segments
      : [];
    const fullTranscript = transcriptSegments
      .map(item => String(item.text || '').trim())
      .filter(Boolean)
      .join(' ');
    const timestampedTranscript = transcriptSegments.map(item => {
      return `[${formatTime(Number(item.start))}–${formatTime(Number(item.end))}] ${String(item.text || '').trim()}`;
    }).filter(line => !line.endsWith('] ')).join('\n');

    session.stage = 'analysis_completed';
    session.videoAnalysis = {
      analyzedAt: new Date().toISOString(),
      duration: analysis.duration,
      hasAudio: analysis.hasAudio,
      transcriptionLanguage: analysis.transcription.language || null,
      transcriptionText: fullTranscript.slice(0, 45000),
      transcriptionError: analysis.transcription.error || null,
      candidates: analysis.candidates,
    };

    const summary = [
      '✅ TRANSCRIÇÃO E ANÁLISE DE TEXTO CONCLUÍDAS!',
      '',
      `⏱ Duração do vídeo: ${formatTime(analysis.duration)}`,
      `🗣 Idioma detectado: ${analysis.transcription.language || 'não identificado'}`,
      `📝 Segmentos transcritos: ${transcriptSegments.length}`,
      `🔤 Caracteres transcritos: ${fullTranscript.length}`,
      '',
    ];

    if (analysis.transcription.error) {
      summary.push('⚠️ A transcrição apresentou um erro: ' + analysis.transcription.error);
      await sendMessage(chatId, summary.join('\n'));
      return true;
    }

    if (!fullTranscript) {
      summary.push('Não encontrei fala reconhecível no vídeo. Confira se o áudio está audível e tente novamente.');
      await sendMessage(chatId, summary.join('\n'));
      return true;
    }

    summary.push('A transcrição abaixo inclui também a publicidade. Os trechos com sinais claros de anúncio não serão escolhidos como ganchos.');
    await sendMessage(chatId, summary.join('\n'));

    await sendLongMessage(
      chatId,
      '📄 TRANSCRIÇÃO COMPLETA COM HORÁRIOS\n\n' + timestampedTranscript
    );

    const candidateLines = [
      '🎯 POSSÍVEIS GANCHOS PARA CORTES',
      '',
      'As sugestões priorizam perguntas, afirmações fortes, contrastes e construções de história. Não são classificações semânticas feitas por uma IA; confira o contexto antes de escolher.',
      '',
    ];

    if (analysis.candidates.length) {
      analysis.candidates.forEach((item, index) => {
        candidateLines.push(
          `${index + 1}. ${formatTime(item.start)}–${formatTime(item.end)} | Pontuação: ${item.score.toFixed(1)}`
        );
        candidateLines.push(`Motivo: ${item.reason}`);
        candidateLines.push(`Trecho: “${item.quote}”`);
        candidateLines.push('');
      });
    } else {
      candidateLines.push('Não encontrei um gancho textual forte com os critérios atuais. A transcrição completa foi enviada acima; revise-a para escolher manualmente um trecho.');
      candidateLines.push('');
    }

    candidateLines.push('Observação: o Whisper transcreve a fala. A seleção de ganchos nesta versão usa critérios de texto e não compreende totalmente ironia, contexto ou intenção do comentarista.');
    candidateLines.push('O arquivo temporário foi apagado após a análise.');
    candidateLines.push('');
    candidateLines.push('Para preparar outro vídeo, envie /novo.');

    await sendLongMessage(chatId, candidateLines.join('\n'));
    return true;
  } catch (error) {
    session.stage = previousStage;
    await sendMessage(chatId, '⚠️ Não consegui analisar esse arquivo: ' + String(error && error.message || error).slice(0, 700) + '\n\nVocê pode tentar outro vídeo.');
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
      'Você pode registrar links e anexar vídeos autorizados para transcrição completa e seleção de possíveis ganchos pelo texto.',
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
      'Para transcrição e análise, anexe um vídeo autorizado de até 20 MB e 15 minutos.',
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
    lines.push('Para transcrever e analisar, anexe também o arquivo de vídeo autorizado aqui no Telegram (até 20 MB e 15 minutos). O link sozinho não fornece o áudio para esta análise.');
    await sendMessage(message.chat.id, lines.join('\n'));
    return true;
  }

  if (session && session.stage === 'link_received') {
    await sendMessage(message.chat.id, 'Seu link já foi registrado. Anexe o arquivo de vídeo autorizado para iniciar a transcrição e análise, ou envie /novo para outro pedido.');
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
