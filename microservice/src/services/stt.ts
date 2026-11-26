// Расшифровка голосовых клиентов — ВЫБОРОЧНО, только где есть подозрение на проблему (решение владельца 06.11).
//
// Свой сервис orbita-stt (faster-whisper на CPU сервера, stt/server.py): аудио не уходит третьим лицам, расход $0.
// Когда расшифровываем (needsTranscript):
//  - голосовое клиента за 7 дней, в диалоге, который ИИ-РОП держит открытым (rop_chat_state.closed = false);
//  - салон после него не ответил живым текстом по сути, или ответил «не слышно / напишите текстом»;
//  - ≤ 3 мин (проверяет сервис по самому аудио: 413 — длиннее);
//  - не больше tenants.rop_stt_daily в день на проект (по умолчанию 50; считаются и неудачные попытки);
//  - результат кешируется в messages.transcript* — повторно не расшифровываем (transcript_at не NULL).
// Аудио берём у Evolution (getBase64FromMediaMessage, только чтение), держим только в памяти и сразу отпускаем.
// После расшифровки подсказка ИИ-РОПа помечается pending: следующий такт разберёт диалог моделью уже с текстом.
// Сервис недоступен → ничего не помечаем, пауза 10 мин, без падений.

import { Prisma } from '@prisma/client';
import { config } from '../lib/config.ts';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { tenantStore } from '../lib/tenant-store.ts';
import { evolution } from './evolution-client.ts';
import { classify, almatyDay, type RopMsg } from './ai-rop-core.ts';
import { STT_MODEL, recordAiUsage } from './ai-usage.ts';

const log = logger.child({ component: 'stt' });

export const VOICE_TYPES = new Set(['audioMessage', 'pttMessage']);
export const MAX_SECONDS = 180;
export const DEFAULT_DAILY = 50;
const LOOKBACK_MS = 7 * 24 * 3600_000;
const STT_TIMEOUT_MS = 6 * 60_000; // 3 мин аудио на CPU — до ~1,5 мин; запас на очередь внутри сервиса
const UNAVAILABLE_PAUSE_MS = 10 * 60_000;
/** «Не слышно, напишите текстом» — салон не ответил по сути: расшифровка нужна. */
const CANT_HEAR_RE = /не слышно|не могу (про|по)слушать|не открывается|не загружается|напишите,? пожалуйста,? текстом|напишите текстом|можете написать|естілмейді|жазып жіберіңіз/i;

export function sttConfigured(): boolean { return !!config.STT_URL; }

/**
 * Нужна ли расшифровка голосового: клиентское, ещё не расшифровывали, диалог открыт, и после него салон не ответил
 * живым текстом по сути («не слышно, напишите» — не ответ). Автосообщения салона и реакции ответом не считаются.
 */
export function needsTranscript(voice: { fromMe: boolean; type: string; transcriptAt: Date | null }, after: RopMsg[], dialogOpen: boolean): boolean {
  if (voice.fromMe || !VOICE_TYPES.has(voice.type) || voice.transcriptAt || !dialogOpen) return false;
  const answered = after.some((m) => m.fromMe && classify(m) === 'salon' && !(m.text && CANT_HEAR_RE.test(m.text)));
  return !answered;
}

/** Осталось расшифровок на сегодня (Алматы). */
export function dailyLeft(limit: number, usedToday: number): number { return Math.max(0, limit - usedToday); }

export type SttResult =
  | { ok: true; text: string; language: string; duration: number; processing: number }
  | { ok: false; reason: 'too_long' | 'bad_audio' | 'unavailable' | 'no_media'; detail?: string };

/** Тесты подменяют HTTP-вызов сервиса. */
export let sttCaller = async (audio: Buffer): Promise<SttResult> => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), STT_TIMEOUT_MS);
  try {
    const res = await fetch(`${config.STT_URL}/transcribe`, {
      method: 'POST', body: new Uint8Array(audio), signal: ctrl.signal,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Max-Seconds': String(MAX_SECONDS) },
    });
    const j: any = await res.json().catch(() => null);
    if (res.status === 200 && j && typeof j.text === 'string') {
      return { ok: true, text: j.text, language: String(j.language ?? ''), duration: Number(j.duration) || 0, processing: Number(j.processing) || 0 };
    }
    if (res.status === 413) return { ok: false, reason: 'too_long', detail: String(j?.duration ?? '') };
    if (res.status === 400) return { ok: false, reason: 'bad_audio', detail: String(j?.detail ?? '') };
    return { ok: false, reason: 'unavailable', detail: `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, reason: 'unavailable', detail: (e as Error).name };
  } finally {
    clearTimeout(t);
  }
};
export function setSttCaller(fn: typeof sttCaller): void { sttCaller = fn; }

let pausedUntil = 0;
export function resetSttPause(): void { pausedUntil = 0; }

const dayStart = (now: Date) => new Date(`${almatyDay(now)}T00:00:00+05:00`);

/** Голосовые к расшифровке у проекта: свежие первыми, с учётом критериев needsTranscript. */
export async function pickVoices(tenantId: string, now: Date, limit: number) {
  const since = new Date(now.getTime() - LOOKBACK_MS);
  const voices = await prisma.message.findMany({
    where: {
      tenantId, fromMe: false, type: { in: [...VOICE_TYPES] }, transcriptAt: null, timestamp: { gte: since },
      conversation: { tenantId, ropState: { closed: false }, instance: { kind: 'evolution' } },   // голос с Cloud API Evolution не скачает
    },
    orderBy: { timestamp: 'desc' },
    take: Math.max(limit * 3, 10),
    select: { id: true, messageId: true, fromMe: true, type: true, transcriptAt: true, timestamp: true, conversationId: true,
      conversation: { select: { chatId: true, instance: { select: { instanceName: true } } } } },
  });
  const out: typeof voices = [];
  for (const v of voices) {
    if (out.length >= limit) break;
    const after = await prisma.message.findMany({
      where: { tenantId, conversationId: v.conversationId, timestamp: { gt: v.timestamp } },
      orderBy: { timestamp: 'asc' }, take: 30,
      select: { fromMe: true, type: true, text: true, timestamp: true },
    });
    if (needsTranscript(v, after, true)) out.push(v);
  }
  return out;
}

export interface SttRunResult { picked: number; transcribed: number; failed: number; unavailable: boolean; left: number }

/**
 * Такт расшифровки проекта: до `max` голосовых по очереди (сервис и так обрабатывает по одному файлу).
 * Удачная расшифровка → текст в messages + подсказка ИИ-РОПа помечена pending (модель разберёт с текстом).
 */
export function runTenantStt(tenantId: string, now: Date = new Date(), max = 5): Promise<SttRunResult> {
  return tenantStore.run({ tenant: tenantId }, async () => {
    const res: SttRunResult = { picked: 0, transcribed: 0, failed: 0, unavailable: false, left: 0 };
    if (!sttConfigured() || Date.now() < pausedUntil) { res.unavailable = true; return res; }
    const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { ropEnabled: true, ropSttDaily: true } });
    if (!t?.ropEnabled) return res;
    const used = await prisma.message.count({ where: { tenantId, transcriptAt: { gte: dayStart(now) } } });
    const left = dailyLeft(t.ropSttDaily ?? DEFAULT_DAILY, used);
    res.left = left;
    if (!left) return res;
    const voices = await pickVoices(tenantId, now, Math.min(max, left));
    res.picked = voices.length;
    for (const v of voices) {
      let audio: Buffer | null = null;
      let r: SttResult;
      try {
        const media = await evolution.getMediaBase64(v.conversation.instance.instanceName, { id: v.messageId, remoteJid: v.conversation.chatId, fromMe: false });
        audio = Buffer.from(media.base64, 'base64');
        r = await sttCaller(audio);
      } catch (e) {
        r = { ok: false, reason: 'no_media', detail: (e as Error).message.slice(0, 120) };
      } finally {
        audio = null; // аудио не храним: ссылка отпущена
      }
      if (!r.ok && r.reason === 'unavailable') {
        pausedUntil = Date.now() + UNAVAILABLE_PAUSE_MS;
        res.unavailable = true;
        log.warn({ tenantId, detail: r.detail }, 'stt unavailable: пауза 10 мин, правила ИИ-РОПа работают без расшифровки');
        break;
      }
      const ok = r.ok && r.text.trim().length > 0;
      await prisma.message.update({
        where: { id: v.id },
        data: {
          transcript: ok ? (r as { text: string }).text.trim().slice(0, 4000) : null,
          transcriptAt: now,
          transcriptLang: r.ok ? (ok ? r.language || null : 'empty') : r.reason === 'too_long' ? 'too_long' : 'error',
        },
      });
      // Единый учёт ИИ: свой сервер, $0 — считаем количество расшифровок (и неудачных попыток).
      await recordAiUsage({ tenantId, feature: 'stt', model: STT_MODEL, usage: { input: 0, output: 0 }, costUsd: 0, at: now });
      if (ok) {
        res.transcribed++;
        // Подсказку ИИ-РОПа — на переразбор с текстом голосового.
        const s = await prisma.ropChatState.findFirst({ where: { tenantId, conversationId: v.conversationId } });
        const na = s?.nextAction as Record<string, unknown> | null;
        if (s && na && !s.closed) {
          await prisma.ropChatState.update({ where: { conversationId: v.conversationId }, data: { nextAction: { ...na, pending: true } as Prisma.InputJsonValue } });
        }
      } else {
        res.failed++;
      }
    }
    return res;
  });
}
