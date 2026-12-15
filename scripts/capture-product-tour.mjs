import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from '@playwright/test';
import sharp from 'sharp';
import { preparePreviewSession } from '../e2e/helpers/preview-session.ts';
import timeline from '../frontend/src/pages/public-site/productTour.json' with { type: 'json' };

const { fps, frames, chapters } = timeline;
const end = i => chapters[i + 1]?.frame ?? frames;
const clock = frame => new Date(Math.floor(frame * 1000 / fps)).toISOString().slice(11, 23);

export const subtitles = 'WEBVTT\n\n' + chapters.map(({frame, description}, i) =>
  clock(frame) + ' --> ' + clock(end(i)) + '\n' + description + '\n'
).join('\n');

// Framing is in CSS pixels of the actual synthetic workspace. Never crop attribution
// from a map or turn an estimate, stale position or missing signature into success.
const shots = [
  { url: '/dashboard', label: 'Start with|Today', ready: '1 route needs a driver',
    from: [268, 113, 796, 612], to: [273, 429, 520, 308] },
  { url: '/routing', label: 'Compare|routes', ready: 'Estimated travel times', map: true,
    from: [11, 105, 1050, 610], action: p => p.locator('button[data-testid^="routing-route-summary-"]').filter({hasText: 'RT-2'}).click() },
  { url: '/dispatch', label: 'Find the|delay', ready: '18 min late', map: true,
    from: [10, 105, 1052, 588], action: p => p.getByRole('button', {name: 'Locate route on map'}).click() },
  { url: '/route-runs/route-gamma-003', label: 'Check the|stop', ready: 'must capture a signature',
    from: [10, 105, 1052, 557], to: [534, 302, 529, 295] },
  { url: '/tracking', label: 'Trace the|drive', ready: 'Recorded history', map: true,
    from: [281, 65, 782, 638], action: p => p.getByRole('button', {name: 'Actual', exact: true}).click() },
  { url: '/pod', label: 'Review|proof', ready: 'Omega Medical',
    from: [266, 285, 800, 529], action: async p => {
      await p.getByRole('combobox', {name: 'Status', exact: true}).click();
      await p.getByRole('option', {name: 'Evidence pending', exact: true}).click();
      await expect(p.getByRole('row', {name: /^Select proof record /}).first()).toContainText('Evidence pending');
    }, to: [269, 115, 790, 531] },
  { url: '/track/demo-token', label: 'Customer|updates', ready: 'Stop progress', mobile: true },
];

async function record(browser, origin, shot) {
  const viewport = shot.mobile ? {width: 410, height: 1280} : {width: 1072, height: shot.map ? 740 : 820};
  const ctx = await browser.newContext({viewport, deviceScaleFactor: 2, isMobile: !!shot.mobile,
    hasTouch: !!shot.mobile, timezoneId: 'America/Denver', locale: 'en-US', reducedMotion: 'reduce', serviceWorkers: 'block'});
  try {
    // Empty credentials, loopback fixture and keyless map assets only. No client
    // traffic, analytics, lead submissions or licensed account tokens in a render.
    const tiles = new Set();
    const errors = [];
    await ctx.route('**/*', route => {
      const req = route.request(), u = new URL(req.url());
      if (u.origin === origin || (u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port === process.env.PLAYWRIGHT_MOCK_API_PORT)) return route.continue();
      const hosts = ['basemaps.arcgis.com', 'server.arcgisonline.com', 'services.arcgisonline.com'];
      if (req.method() === 'GET' && u.protocol === 'https:' && hosts.includes(u.hostname) &&
          !u.search && !req.headers().authorization) return route.continue({headers: {...req.headers(), referer: undefined}});
      return route.abort();
    });
    const p = await ctx.newPage();
    p.setDefaultTimeout(11000);
    p.on('pageerror', error => errors.push(error.message));
    p.on('response', res => { if (res.ok() && /tile\/\d/.test(res.url())) tiles.add(res.url()); });
    if (!shot.mobile) await preparePreviewSession(p, {role: 'dispatcher'});
    await p.clock.setFixedTime(new Date('2026-12-15T15:30:00Z'));
    await p.goto(origin + shot.url, {waitUntil: 'domcontentloaded'});
    await expect(p.getByText(shot.mobile ? /Trovan local preview/i : /Preview data mode/i).first()).toBeVisible();
    await expect(p.getByText(shot.ready, {exact: false}).first()).toBeVisible();
    if (shot.url === '/tracking') await p.getByText('Route trace', {exact: true}).evaluate(el => el.scrollIntoView({block: 'start'}));
    if (shot.mobile) {
      const vehicle = await p.getByRole('heading', {name: 'Vehicle', exact: true}).boundingBox();
      const signal = await p.getByText('Live location is not currently available.').boundingBox();
      shot.from = [0, vehicle.y - 27, viewport.width, signal.y - vehicle.y + signal.height + 53];
      const progress = await p.getByRole('heading', {name: 'Stop progress'}).boundingBox();
      const last = await p.getByText('Stop 2', {exact: true}).boundingBox();
      shot.to = [0, progress.y - 26, viewport.width, last.y - progress.y + 148];
      if (shot.to[1] + shot.to[3] > viewport.height) throw new Error('Customer progress is clipped');
    }
    const grab = async () => {
      await p.evaluate(() => document.fonts.ready);
      if (shot.map) {
        await expect.poll(() => tiles.size).toBeGreaterThan(0);
        await expect(p.getByText(/Powered by Esri/).first()).toBeVisible();
      }
      await p.waitForLoadState('networkidle', {timeout: 5000}).catch(() => {});
      await p.waitForTimeout(650);
      if (shot.map) {
        const credit = await p.getByText(/Powered by Esri/).first().boundingBox();
        const bottom = Math.ceil(credit.y + credit.height);
        if (bottom > viewport.height || credit.x < shot.from[0] || credit.x + credit.width > shot.from[0] + shot.from[2]) {
          throw new Error('Map attribution outside the shot: ' + JSON.stringify(credit));
        }
        shot.from[3] = Math.max(shot.from[3], bottom - shot.from[1] + 3);
      }
      await expect(p.getByText(/Basemap unavailable|Workspace Failed To Render/i)).toHaveCount(0);
      if (errors.length) throw new Error(errors.join('; '));
      return (await p.screenshot({animations: 'disabled'})).toString('base64');
    };
    const first = await grab();
    if (!shot.action) return [first];
    await shot.action(p);
    await p.mouse.move(0,0);
    const next = await grab();
    if (next === first) throw new Error('Interaction did not change ' + shot.url);
    return [first, next];
  } finally {
    await ctx.close();
  }
}

// A separate, offline canvas handles the camera. Only settled browser pixels
// enter the edit; page load time cannot change chapter or caption timing.
async function compose(editor, shot, images, index) {
  await editor.evaluate(async ({shot, images, index, total}) => {
    const sources = await Promise.all(images.map(async src => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + src;
      await img.decode();
      return img;
    }));
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 800;
    const c = canvas.getContext('2d');
    c.imageSmoothingQuality = 'high';
    c.fillStyle = '#10272b';
    c.fillRect(0, 0, 1280, 800);
    c.drawImage(window.wordmark, 34, 50, 184, 47);
    c.font = '600 21px Instrument';
    c.fillStyle = '#89e1cc';
    c.fillText('0' + (index + 1) + '   /   0' + total, 36, 268);
    c.fillStyle = '#ffffff';
    c.font = '600 48px Instrument';
    shot.label.split('|').forEach((line, i) => c.fillText(line, 34, 335 + i * 56));
    for (let i = 0; i < total; i++) {
      c.fillStyle = i <= index ? '#73ddc2' : '#365357';
      c.fillRect(36 + 33 * i, 451, 25, 5);
    }
    c.font = '500 21px Instrument';
    c.fillStyle = '#bfd2d3';
    c.fillText('Sample fleet', 36, 665);
    window.render = (step, poster) => {
      const active = sources.length > 1 && step >= 0.5;
    const t = sources.length > 1 ? Number(active) : step * step * (3 - 2 * step);
      const [x, y, w, h] = shot.from.map((v, i) => v + ((shot.to ?? shot.from)[i] - v) * t);
      const scale = Math.min(947 / w, 644 / h);
      c.fillStyle = '#10272b';
      c.fillRect(300, 0, 980, 800);
      c.drawImage(sources[Number(active)], x*2, y*2, w*2, h*2,
        774 - w * scale / 2, 363 - h * scale / 2, w * scale, h * scale);
      return canvas.toDataURL(poster ? 'image/png' : 'image/jpeg', 0.98).split(',')[1];
    };
  }, {shot: {label: shot.label, from: shot.from, to: shot.to}, images, index, total: chapters.length});
}

export async function captureTour(browser, baseUrl, outputRoot) {
  const {protocol, hostname, origin} = new URL(baseUrl);
  if (protocol !== 'http:' || hostname !== '127.0.0.1') throw new Error('Use the local synthetic preview at 127.0.0.1');
  if (shots.length !== chapters.length || chapters[0].frame !== 0 || chapters.some((c,i) => end(i) <= c.frame)) throw new Error('Invalid chapter timeline');
  const file = suffix => path.join(outputRoot, 'trovan-product-tour' + suffix);
  const editor = await browser.newPage();
  const asset = name => readFileSync(path.resolve('frontend/public', name)).toString('base64');
  await editor.evaluate(async ({font, logo}) => {
    const face = new FontFace('Instrument', 'url(data:font/woff2;base64,' + font + ')', {weight:'400 900'});
    document.fonts.add(await face.load());
    window.wordmark = new Image();
    window.wordmark.src = 'data:image/png;base64,' + logo;
    await window.wordmark.decode();
  }, {font: asset('fonts/instrument-sans-latin.woff2'), logo: asset('brand/assets/trovan-half-script.png')});
  const render = async (step, poster=false) => Buffer.from(await editor.evaluate(([t,p]) => window.render(t,p), [step, poster]), 'base64');
  const captures = [];
  for (const shot of shots) {
    console.log('Capturing ' + shot.url);
    captures.push(await record(browser, origin, shot));
  }
  const encoder = spawn('ffmpeg', ['-v','error','-y','-f','image2pipe','-framerate',String(fps),'-vcodec','mjpeg','-i','pipe:0',
    '-an','-c:v','libx264','-pix_fmt','yuv420p','-crf','17','-movflags','+faststart',
    '-force_key_frames',chapters.map(c => c.frame / fps).join(','),file('.mp4')], {stdio:['pipe','ignore','inherit']});
  const closed = once(encoder, 'close');
  try {
    for (const [i, shot] of shots.entries()) {
      await compose(editor, shot, captures[i], i);
      if (i === 0) {
        const poster = await render(0, true);
        writeFileSync(file('-poster.png'), poster);
        for (const width of [1280, 640, 768]) {
          await sharp(poster).resize(width).webp({ quality: 91, smartSubsample: true }).toFile(file('-poster' + (width === 1280 ? '' : '-' + width) + '.webp'));
        }
      }
      const length = end(i) - chapters[i].frame;
      let lastStep, buffer;
      for (let n = 0; n < length; n++) {
        const step = shot.action || shot.mobile ? Number(n >= length * 0.46) : Math.max(0, Math.min(1, (n / length - 0.28) / 0.34));
        if (lastStep !== step) buffer = await render(step);
        lastStep = step;
        if (!encoder.stdin.write(buffer)) await once(encoder.stdin, 'drain');
      }
    }
  } finally {
    encoder.stdin.end();
    await editor.close();
  }
  if ((await closed)[0] !== 0) throw new Error('Tour encoding failed');
  const probe = execFileSync('ffprobe', ['-v','error','-select_streams','v:0','-show_entries','stream=nb_frames','-of','json',file('.mp4')]);
  if (Number(JSON.parse(probe).streams[0].nb_frames) !== frames) throw new Error('Tour frame count mismatch');
  writeFileSync(file('.vtt'), subtitles);
}
