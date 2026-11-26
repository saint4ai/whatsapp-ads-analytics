// Ротация WhatsApp-ссылки на лендинге воркшопа.
// Кнопка "вступить" на onai.academy/workshop читает invite-ссылку из рантайм-файла
// /var/lib/workshop/whatsapp-link.json (на проде). Cohort-scheduler перезаписывает его
// каждый день после создания новой группы когорты — чтобы лендинг вёл в актуальную группу.
//
// Формат файла: { link, updatedAt } — как у текущего Telegram-бота (@aianalisttp_bot),
// который тоже правит этот файл вручную.

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'landing-link' });

const LINK_PATH = process.env.LANDING_LINK_PATH || '/var/lib/workshop/whatsapp-link.json';

/** Перезаписать landing-ссылку текущей invite-ссылкой группы. */
export async function rotateLandingLink(inviteLink: string): Promise<void> {
  const payload = JSON.stringify({ link: inviteLink, updatedAt: new Date().toISOString() }, null, 2);
  await mkdir(dirname(LINK_PATH), { recursive: true });
  await writeFile(LINK_PATH, payload, 'utf8');
  log.info({ path: LINK_PATH, inviteLink }, 'landing link rotated');
}
