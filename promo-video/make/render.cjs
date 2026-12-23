/**
 * The film:              node render.cjs <out.mp4>
 * Only its sound again:  node render.cjs --sound <film.mp4>
 * Stills:                node render.cjs --still 3.2,12 <folder>
 * film.html draws any moment; this steps through the frames in several browsers and joins them with the music.
 * Needs Chrome, ffmpeg, Python with numpy and playwright-core (PLAYWRIGHT_CORE can point to it).
 */
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process'), { once } = require('node:events');
const FPS = 60, args = process.argv.slice(2), here = f => path.join(__dirname, f);
async function open() {
  const browser = await chromium.launch({ channel: 'chrome', args: ['--allow-file-access-from-files', '--window-size=1920,1240'] });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } }), problems = [];
  page.on('pageerror', e => problems.push(e.message));
  await page.route('**/takes/*.json', r => r.fulfill({ body: fs.readFileSync(here('takes/' + path.basename(r.request().url()))), contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' } }));
  await page.goto('file://' + here('film.html')); await page.evaluate(() => setup());
  return { browser, page, problems };
}
const run = async (cmd, a) => { const [code] = await once(spawn(cmd, a, { stdio: ['ignore', 'ignore', 'inherit'] }), 'close'); assert.equal(code, 0, cmd + ' failed'); };
async function part(from, to, file) {
  const { browser, page, problems } = await open();
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false }); // this session does not know the page's viewport
    const ff = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-framerate', FPS, '-c:v', 'png', '-i', '-', '-c:v', 'libx264rgb', '-preset', 'ultrafast', '-crf', '0', file], { stdio: ['pipe', 'inherit', 'inherit'] });
    for (let n = from; n < to; n++) {
      await page.evaluate(t => seek(t), n / FPS);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
      if (!ff.stdin.write(Buffer.from(data, 'base64'))) await once(ff.stdin, 'drain');
    }
    ff.stdin.end(); const [code] = await once(ff, 'close'); assert.equal(code, 0); assert.deepEqual(problems, []);
  } finally { await browser.close(); }
}
/** Joins picture and music, with the music at -15 LUFS: a comfortable level next to other videos. */
async function encode(picture, wav, video, out) {
  const report = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', wav, '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const loud = Number(report.match(/I:\s+(-[\d.]+) LUFS/g).at(-1).match(/-[\d.]+/)[0]);
  await run('ffmpeg', ['-v', 'error', '-y', ...picture, '-i', wav, '-map', '0:v', '-map', '1:a', ...video,
    '-af', `volume=${(-15 - loud).toFixed(1)}dB,alimiter=limit=0.84:level=false`, '-ar', '48000', '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', out]);
}
(async () => {
  if (args[0] === '--still') {
    const { browser, page, problems } = await open(); fs.mkdirSync(args[2], { recursive: true });
    for (const t of args[1].split(',').map(Number)) { await page.evaluate(t => seek(t), t); await page.screenshot({ path: path.join(args[2], t.toFixed(2).padStart(5, '0') + '.jpg'), type: 'jpeg', quality: 90 }); }
    await browser.close(); assert.deepEqual(problems, []); return;
  }
  if (args[0] === '--sound') {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pion-sound-')), wav = path.join(work, 'music.wav'), out = path.join(work, 'film.mp4');
    await run('python3', [here('music.py'), wav]); await encode(['-i', args[1]], wav, ['-c:v', 'copy'], out);
    fs.copyFileSync(out, args[1]); fs.rmSync(work, { recursive: true }); console.log('New sound for', args[1]); return;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pion-film-')), total = 34 * FPS, parts = 8, name = i => path.join(work, i + '.mkv'), edge = i => Math.round(i * total / parts), wav = path.join(work, 'music.wav');
  await Promise.all([run('python3', [here('music.py'), wav]), ...Array.from({ length: parts }, (_, i) => part(edge(i), edge(i + 1), name(i)))]);
  fs.writeFileSync(path.join(work, 'parts.txt'), Array.from({ length: parts }, (_, i) => `file '${name(i)}'\n`).join(''));
  for (let i = 0; i < parts; i++) assert.equal(spawnSync('ffprobe', ['-v', 'error', '-count_packets', '-show_entries', 'stream=width,height,nb_read_packets', '-of', 'csv=p=0', name(i)], { encoding: 'utf8' }).stdout.trim(), `1920,1080,${edge(i + 1) - edge(i)}`);
  await encode(['-f', 'concat', '-safe', '0', '-i', path.join(work, 'parts.txt')], wav, ['-vf', 'noise=alls=3:allf=t,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-c:v', 'libx264', '-preset', 'slow', '-tune', 'grain', '-crf', '19',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'], args[0]);
  fs.rmSync(work, { recursive: true }); console.log('Rendered', args[0]);
})().catch(e => { console.error(e); process.exit(1); });
