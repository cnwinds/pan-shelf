import fs from 'node:fs';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { migrateLegacy } from './db.mjs';
import { getSettings } from './settings.mjs';
import { recoverOnBoot } from './jobs.mjs';
import { startScheduler } from './scheduler.mjs';
import { WEB_DIST, SERVER_INFO } from './paths.mjs';
import { initCatalog } from './catalog.mjs';
import { startCatalogSync } from './catalog-sync.mjs';
import { startPanInventorySync } from './pan-inventory.mjs';
import { startReviewSync } from './reviews.mjs';
import { startShareSerialSync } from './share-serial.mjs';
import { startLinkCheck } from './link-check.mjs';
import { startLibraryPublish } from './library-publish.mjs';
import { startAnalyzer } from './analyze.mjs';
import { startFeedbackSync } from './feedback.mjs';
import { startSiteMetaBackfill } from './site-meta.mjs';
import { repickMultiFormat, reclassifyZstdFormat, admitPkgFormat } from './linkpick.mjs';
import routes from './api.mjs';
import './tasks/crawl.mjs';
import './tasks/transfer.mjs';
import './tasks/du.mjs';
import './tasks/dedupe.mjs';
import './tasks/remove.mjs';

const migrated = migrateLegacy();
if (migrated) console.log(`已导入旧版数据：帖子 ${migrated.posts}，链接 ${migrated.links}，用量记录 ${migrated.du}`);
initCatalog();
const repicked = repickMultiFormat();
if (repicked) console.log(`改为每种格式各收一个版本：${repicked} 条原先自动跳过的链接改回「可入盘」`);
const zstd = reclassifyZstdFormat();
if (zstd.updated || zstd.restored) {
  console.log(`识别 ZSTD 格式：${zstd.updated} 条链接改标为 zstd${zstd.restored ? `，另有 ${zstd.restored} 条改回「可入盘」` : ''}`);
}
const pkgAdmitted = admitPkgFormat();
if (pkgAdmitted) console.log(`改为收录 fPKG：${pkgAdmitted} 条原先自动跳过的 PKG 链接改回「可入盘」`);
const interrupted = recoverOnBoot();
if (interrupted) console.log(`上次有 ${interrupted} 个任务未完成，已标记为「已中断」，可在任务页重新运行`);

const app = Fastify({ logger: false });
app.addContentTypeParser('*', (req, payload, done) => done(null, {}));
app.setErrorHandler((err, req, reply) => {
  reply.code(err.statusCode || 500).send({ error: err.message || String(err) });
});
await app.register(routes);

if (fs.existsSync(WEB_DIST)) {
  await app.register(fastifyStatic, { root: WEB_DIST });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: '接口不存在' });
    reply.sendFile('index.html');
  });
}

const port = Number(process.env.PS5WATCH_PORT) || getSettings().server.port;
try {
  await app.listen({ host: process.env.PS5WATCH_HOST || '127.0.0.1', port });
} catch (e) {
  if (e.code === 'EADDRINUSE') { console.error(`端口 ${port} 已被占用，可能服务已经在运行了：http://127.0.0.1:${port}`); process.exit(1); }
  throw e;
}
fs.writeFileSync(SERVER_INFO, JSON.stringify({ pid: process.pid, port, started_at: new Date().toISOString() }));
const cleanup = () => { try { const s = JSON.parse(fs.readFileSync(SERVER_INFO, 'utf8')); if (s.pid === process.pid) fs.unlinkSync(SERVER_INFO); } catch {} process.exit(0); };
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

startScheduler();
startCatalogSync();
startPanInventorySync();
startReviewSync();
startShareSerialSync();
startLinkCheck();
startLibraryPublish();
startAnalyzer();
startFeedbackSync();
startSiteMetaBackfill();
console.log(`盘架 PanShelf 已启动：http://127.0.0.1:${port}`);
