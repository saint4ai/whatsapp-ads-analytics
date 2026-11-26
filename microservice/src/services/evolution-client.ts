// Evolution API клиент.
// Слим-порт из AI-targetolog (src/server/services/whatsapp/evolution-client.ts).
// Используем нативный fetch, без axios.

import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'evolution-client' });

export interface SessionInfo {
  sessionId: string;
  instanceName: string;
  phoneNumber?: string;
  isOnline: boolean;
  status: 'pending' | 'connecting' | 'connected' | 'disconnected' | 'error';
  qrCode?: string;
  pairingCode?: string;
}

export interface InstanceFetchInfo {
  id?: string;
  name: string;
  connectionStatus: 'open' | 'close' | 'connecting' | 'refused';
  ownerJid: string | null;
  profileName: string | null;
  number: string | null;
}

class EvolutionClient {
  private baseUrl = config.EVOLUTION_API_URL;
  private apiKey = config.EVOLUTION_API_KEY;

  private async request<T>(method: string, path: string, body?: unknown, timeoutMs = 15000): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json', apikey: this.apiKey },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      let data: unknown = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* not json */ }
      if (!res.ok) {
        const msg = (data as any)?.response?.message ?? (data as any)?.message ?? res.statusText;
        const errMsg = Array.isArray(msg) ? msg.join(', ') : String(msg);
        const err = new Error(`Evolution ${method} ${path} → HTTP ${res.status}: ${errMsg}`);
        (err as any).status = res.status;
        throw err;
      }
      return data as T;
    } finally {
      clearTimeout(t);
    }
  }

  formatInstanceName(s: string): string {
    return s.replace(/[^a-zA-Z0-9_]/g, '_');
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.request<unknown>('GET', '/', undefined, 5000);
      return true;
    } catch { return false; }
  }

  /** Создать инстанс. По умолчанию вернёт QR; если передан number — вернёт pairing-code. */
  async createInstance(opts: { instanceName: string; webhookUrl: string; number?: string }): Promise<{ qrCode?: string; pairingCode?: string; raw: any }> {
    const instanceName = this.formatInstanceName(opts.instanceName);
    const body: Record<string, unknown> = {
      instanceName,
      qrcode: true,
      integration: 'WHATSAPP-BAILEYS',
      webhook: {
        url: opts.webhookUrl,
        byEvents: false,
        events: [
          'QRCODE_UPDATED',
          'CONNECTION_UPDATE',
          'MESSAGES_UPSERT',
          'MESSAGES_UPDATE',
          'SEND_MESSAGE',
          'GROUP_PARTICIPANTS_UPDATE',
        ],
      },
    };
    if (opts.number) body.number = opts.number;

    log.info({ instanceName, hasNumber: !!opts.number }, 'create instance');
    const raw = await this.request<any>('POST', '/instance/create', body, 20000);

    // qrcode объект может вернуться сразу.
    // ВАЖНО: qr.code — это сырые данные QR (base64 строки через запятую), НЕ 8-символьный pairing code.
    // Pairing code присутствует только если в request передан number (phone-pair режим).
    const qr = raw?.qrcode;
    let qrCode: string | undefined;
    let pairingCode: string | undefined;
    if (qr) {
      pairingCode = qr.pairingCode || undefined;
      const b64 = qr.base64;
      if (b64) qrCode = b64.startsWith('data:') ? b64 : `data:image/png;base64,${b64}`;
    }
    return { qrCode, pairingCode, raw };
  }

  /** Запросить QR/pairing code для существующего инстанса. */
  async connect(instanceName: string, number?: string): Promise<{ qrCode?: string; pairingCode?: string }> {
    const name = this.formatInstanceName(instanceName);
    const path = number
      ? `/instance/connect/${name}?number=${encodeURIComponent(number)}`
      : `/instance/connect/${name}`;
    const r = await this.request<any>('GET', path, undefined, 15000);
    const b64 = r?.base64;
    // ВАЖНО: r.code — это сырые данные QR, НЕ pairing code. См. createInstance.
    return {
      pairingCode: r?.pairingCode || undefined,
      qrCode: b64 ? (b64.startsWith('data:') ? b64 : `data:image/png;base64,${b64}`) : undefined,
    };
  }

  async getConnectionState(instanceName: string): Promise<string> {
    try {
      const r = await this.request<any>('GET', `/instance/connectionState/${this.formatInstanceName(instanceName)}`, undefined, 5000);
      return r?.instance?.state ?? 'close';
    } catch { return 'close'; }
  }

  /**
   * Restart instance — пересоздаёт WebSocket БЕЗ потери pair (auth-state в volume сохраняется).
   * Используется watchdog'ом для борьбы с silent-disconnect (когда state=open, но WhatsApp
   * не доставляет события).
   */
  async restartInstance(instanceName: string): Promise<unknown> {
    return this.request<unknown>('POST', `/instance/restart/${this.formatInstanceName(instanceName)}`, undefined, 20000);
  }

  /**
   * Возвращает чаты инстанса с unreadCount. Используется watchdog'ом для отличия
   * "клиенты не пишут" (unread=0) от "silent disconnect" (unread>0 свежие, но
   * webhook их не доставил в наш event_log).
   */
  async findChats(instanceName: string): Promise<any[]> {
    try {
      const r = await this.request<any>('POST', `/chat/findChats/${this.formatInstanceName(instanceName)}`, {}, 10000);
      return Array.isArray(r) ? r : [];
    } catch (e) {
      log.warn({ err: (e as Error).message, instanceName }, 'findChats failed');
      return [];
    }
  }

  /** Страница сохранённых сообщений инстанса (вкл. историю, синхронизированную при подключении),
   *  свежие первыми. Только чтение — для импорта истории (services/wa-history-import.ts). */
  async findMessages(instanceName: string, page: number, offset: number): Promise<{ total: number; pages: number; records: any[] }> {
    const r = await this.request<any>('POST', `/chat/findMessages/${this.formatInstanceName(instanceName)}`, { where: {}, page, offset }, 60000);
    const m = r?.messages ?? {};
    return { total: Number(m.total) || 0, pages: Number(m.pages) || 0, records: Array.isArray(m.records) ? m.records : [] };
  }

  async fetchInstances(instanceName?: string): Promise<InstanceFetchInfo[]> {
    const path = instanceName
      ? `/instance/fetchInstances?instanceName=${this.formatInstanceName(instanceName)}`
      : '/instance/fetchInstances';
    const r = await this.request<InstanceFetchInfo[]>('GET', path, undefined, 5000);
    return Array.isArray(r) ? r : [];
  }

  async logout(instanceName: string): Promise<void> {
    try { await this.request<unknown>('DELETE', `/instance/logout/${this.formatInstanceName(instanceName)}`, undefined, 5000); }
    catch (e) { log.warn({ err: (e as Error).message }, 'logout failed (ignored)'); }
  }

  async deleteInstance(instanceName: string): Promise<void> {
    try { await this.request<unknown>('DELETE', `/instance/delete/${this.formatInstanceName(instanceName)}`, undefined, 5000); }
    catch (e) {
      const msg = (e as Error).message;
      if (msg.includes('404')) return;
      throw e;
    }
  }

  async sendText(instanceName: string, to: string, text: string): Promise<unknown> {
    return this.request<unknown>('POST', `/message/sendText/${this.formatInstanceName(instanceName)}`, {
      number: to,
      text,
    });
  }

  /** Группы, в которых состоит номер инстанса (без участников): для выбора чата уведомлений в админке. */
  async fetchGroups(instanceName: string): Promise<{ id: string; subject: string; size: number | null }[]> {
    const r = await this.request<any>('GET', `/group/fetchAllGroups/${this.formatInstanceName(instanceName)}?getParticipants=false`, undefined, 20000);
    return (Array.isArray(r) ? r : [])
      .filter((g: any) => typeof g?.id === 'string' && g.id.endsWith('@g.us'))
      .map((g: any) => ({ id: g.id, subject: String(g.subject ?? ''), size: typeof g.size === 'number' ? g.size : null }));
  }

  /** Страница сообщений чата (от новых к старым) из хранилища Evolution: только чтение. */
  async findChatMessages(instanceName: string, remoteJid: string, page: number, perPage: number): Promise<{ total: number; pages: number; page: number; records: any[] }> {
    const r = await this.request<any>('POST', `/chat/findMessages/${this.formatInstanceName(instanceName)}`,
      { where: { key: { remoteJid } }, page, offset: perPage }, 20000);
    const m = r?.messages ?? {};
    return { total: Number(m.total) || 0, pages: Number(m.pages) || 0, page: Number(m.currentPage) || page, records: Array.isArray(m.records) ? m.records : [] };
  }

  /** Медиа сообщения в base64 (голосовое для расшифровки): только чтение. Ответ Evolution v2.3.7: {base64, mimetype, size}. */
  async getMediaBase64(instanceName: string, key: { id: string; remoteJid: string; fromMe: boolean }, timeoutMs = 30000): Promise<{ base64: string; mimetype: string | null }> {
    const r = await this.request<any>('POST', `/chat/getBase64FromMediaMessage/${this.formatInstanceName(instanceName)}`,
      { message: { key }, convertToMp4: false }, timeoutMs);
    if (!r?.base64 || typeof r.base64 !== 'string') throw new Error('Evolution: медиа без base64');
    return { base64: r.base64, mimetype: typeof r.mimetype === 'string' ? r.mimetype : null };
  }

  /** Перезаписать webhook на инстансе (если выпал из синка). */
  async setWebhook(instanceName: string, webhookUrl: string): Promise<unknown> {
    return this.request<unknown>('POST', `/webhook/set/${this.formatInstanceName(instanceName)}`, {
      url: webhookUrl,
      enabled: true,
      events: [
        'QRCODE_UPDATED',
        'CONNECTION_UPDATE',
        'MESSAGES_UPSERT',
        'MESSAGES_UPDATE',
        'SEND_MESSAGE',
        'GROUP_PARTICIPANTS_UPDATE',
      ],
      webhookByEvents: false,
    });
  }

  // ── Группы (когорты воркшопа) ──────────────────────────────────────────

  /** Нормализовать участника к bare-номеру (только цифры). Принимает "77..@s.whatsapp.net" или цифры. */
  private normalizeParticipant(p: string): string {
    return p.split('@')[0].replace(/\D/g, '');
  }

  /** Создать группу. participants — массив номеров/JID; пустой массив допустим. */
  async createGroup(instanceName: string, subject: string, participants: string[]): Promise<{ groupJid: string }> {
    const r = await this.request<any>('POST', `/group/create/${this.formatInstanceName(instanceName)}`, {
      subject,
      participants: participants.map((p) => this.normalizeParticipant(p)),
    }, 20000);
    const groupJid = r?.id ?? r?.groupJid ?? r?.jid;
    if (!groupJid) throw new Error('createGroup: groupJid not returned');
    return { groupJid: String(groupJid) };
  }

  async updateGroupSubject(instanceName: string, groupJid: string, subject: string): Promise<void> {
    await this.request<unknown>('POST', `/group/updateGroupSubject/${this.formatInstanceName(instanceName)}?groupJid=${encodeURIComponent(groupJid)}`, { subject });
  }

  async updateGroupDescription(instanceName: string, groupJid: string, description: string): Promise<void> {
    await this.request<unknown>('POST', `/group/updateGroupDescription/${this.formatInstanceName(instanceName)}?groupJid=${encodeURIComponent(groupJid)}`, { description });
  }

  async updateGroupPicture(instanceName: string, groupJid: string, imageUrl: string): Promise<void> {
    await this.request<unknown>('POST', `/group/updateGroupPicture/${this.formatInstanceName(instanceName)}?groupJid=${encodeURIComponent(groupJid)}`, { image: imageUrl });
  }

  /** Получить инвайт-ссылку группы. Возвращает полный https://chat.whatsapp.com/<code>. */
  async fetchInviteCode(instanceName: string, groupJid: string): Promise<string> {
    const r = await this.request<any>('GET', `/group/inviteCode/${this.formatInstanceName(instanceName)}?groupJid=${encodeURIComponent(groupJid)}`, undefined, 10000);
    const code = r?.inviteCode ?? r?.code;
    if (!code) throw new Error('fetchInviteCode: inviteCode not returned');
    return `https://chat.whatsapp.com/${code}`;
  }

  async fetchParticipants(instanceName: string, groupJid: string): Promise<Array<{ id: string }>> {
    const r = await this.request<any>('GET', `/group/participants/${this.formatInstanceName(instanceName)}?groupJid=${encodeURIComponent(groupJid)}`, undefined, 10000);
    const list = r?.participants ?? r;
    return Array.isArray(list) ? list.map((p: any) => ({ id: String(p?.id ?? p) })) : [];
  }

  /** Отправить медиа (image|video) в чат/группу. media — url, base64 или путь. */
  async sendMedia(instanceName: string, to: string, media: string, type: 'image' | 'video', caption?: string): Promise<void> {
    await this.request<unknown>('POST', `/message/sendMedia/${this.formatInstanceName(instanceName)}`, {
      number: to,
      to,
      mediatype: type,
      media,
      caption,
    }, 30000);
  }
}

export const evolution = new EvolutionClient();

/** Приведение state Evolution → наш статус. */
export function mapState(state: string | undefined | null): SessionInfo['status'] {
  switch (String(state ?? '').toLowerCase()) {
    case 'open': return 'connected';
    case 'connecting': return 'connecting';
    case 'close': case 'refused': return 'disconnected';
    default: return 'pending';
  }
}

// Классификация обрыва по DisconnectReason (Baileys) из connection.update:
//   recoverable   — restart с сохранением auth-state поможет (408 timedOut, 428 connectionClosed,
//                   515 restartRequired);
//   unrecoverable — pair мёртв, нужен НОВЫЙ QR (401 loggedOut, 403 forbidden/banned,
//                   411 multideviceMismatch, 440 connectionReplaced, 500 badSession, conflict/device_removed).
const RECOVERABLE_CODES = new Set([408, 428, 515]);
const UNRECOVERABLE_CODES = new Set([401, 403, 411, 440, 500]);
export function classifyDisconnect(data: any): 'recoverable' | 'unrecoverable' | 'unknown' {
  const code = Number(
    data?.statusReason ?? data?.reason
    ?? data?.lastDisconnect?.error?.output?.statusCode
    ?? data?.lastDisconnect?.error?.output?.payload?.statusCode ?? NaN,
  );
  if (RECOVERABLE_CODES.has(code)) return 'recoverable';
  if (UNRECOVERABLE_CODES.has(code)) return 'unrecoverable';
  // Текстовый фолбэк, если numeric-код не пришёл (Evolution шлёт reasonNode/conflict как строку).
  const s = JSON.stringify(data ?? '').toLowerCase();
  if (/device_removed|logged.?out|loggedout|multidevice|bad.?session|conflict|replaced|forbidden/.test(s)) return 'unrecoverable';
  if (/restart.?required|connection.?closed|timed.?out/.test(s)) return 'recoverable';
  return 'unknown';
}
