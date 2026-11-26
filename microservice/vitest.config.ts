import { defineConfig } from 'vitest/config';

// config.ts валидирует env через zod и падает без обязательных полей — подставляем заглушки,
// чтобы импорт модулей в тестах не ронялся. К реальной БД/API тесты не ходят (prisma мокается).
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    env: {
      DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
      EVOLUTION_API_URL: 'http://localhost:8080',
      EVOLUTION_API_KEY: 'test-key',
      WEBHOOK_PUBLIC_URL: 'http://localhost:3010',
      ADMIN_PASSWORD: 'test-password',
      SESSION_SECRET: 'test-session-secret-at-least-32-characters-long',
      APPS_SCRIPT_API_KEY: 'test-api-key',
    },
  },
});
