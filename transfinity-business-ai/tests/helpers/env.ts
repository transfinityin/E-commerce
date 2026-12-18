// Environment for every test process. A dedicated database (never the dev database) is used.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/transfinity_test';
process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.STORAGE_DIR = process.env.TEST_STORAGE_DIR ?? '.test-storage';
process.env.AI_PROVIDER = 'rules';
process.env.AI_RETRY_DELAYS_MS = '1,1';
process.env.RESEARCH_ALLOW_PRIVATE_HOSTS = 'true';
process.env.RESEARCH_MIN_DELAY_MS = '0';
process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
process.env.RATE_LIMIT_PER_MINUTE = '100000';
process.env.DELETION_GRACE_DAYS = '0';
for (const k of ['SMTP_HOST', 'WHATSAPP_ACCESS_TOKEN', 'STT_BASE_URL']) delete process.env[k];
