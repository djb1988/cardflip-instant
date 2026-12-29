// Moving pet videos. A buyer pays first, then one 6-second video is made from the finished picture. Each order has two tries at most:
// the video itself and one free remake. The money for both is set aside before the button shows, for every video that can still be sold.
export const MOTION = {
  earth: 'Animate this exact picture as one continuous shot. The camera is locked and never moves, zooms or cuts. The pet keeps exactly the same face, eyes, ears, coat, colors and markings throughout, and stays seated on the wooden shelf. It stares at the camera. After half a second, still staring at the camera, it slides the front paw nearest to planet Earth low behind Earth, between its own body and the globe. Keeping that paw flat against Earth, it slowly stretches the leg straight out, away from its body, and drives Earth across the wood in one continuous outward shove. Earth stays pinned to the moving paw until it clears the nearest edge of the shelf and falls. Then the paw comes back down onto the shelf. Earth drops out of the bottom of the picture. The pet stays seated. Its eyes follow Earth down, then return to the camera with one slow, unbothered blink. Realistic animal movement and weight, four legs, no talking, no text. Sound: a soft wooden rolling sound, then silence. No music, no voice.',
};
// Google's prices in tenths of a cent, rounded up.
export const COST = { picture: 35, check: 1, clip: 430 };
const MIN = 6e4, KEEP = 14 * 86400e3, now = () => Date.now();
const sum = (r) => r.reduce((a, b) => a + b, 0);

export async function spend(env, mils) {
  const { id } = JSON.parse(env.CREDIT || '{"id":"none"}');
  await env.DB.prepare('INSERT INTO settings(k,v) VALUES(?1,?2) ON CONFLICT(k) DO UPDATE SET v=CAST(CAST(v AS INTEGER)+?2 AS TEXT)').bind('spent:' + id, String(mils)).run();
}
// What is left of the prepaid credit, what paid orders may still need, and what is free for ordinary pictures.
export async function ledger(env) {
  const { id, cents } = JSON.parse(env.CREDIT || '{"id":"none","cents":0}');
  const [a, b, c] = await env.DB.batch([env.DB.prepare('SELECT v FROM settings WHERE k=?').bind('spent:' + id), env.DB.prepare('SELECT status,tries,ready FROM clips WHERE test=0'), env.DB.prepare("SELECT v FROM settings WHERE k='clips_paused'")]);
  const left = cents * 10 - +(a.results[0]?.v || 0), rows = b.results, sold = rows.length, stock = +(env.CLIP_STOCK || 0);
  const owed = sum(rows.map((r) => (r.status === 'deleted' || r.status === 'refunded' || (r.status === 'ready' && r.ready < now() - KEEP) ? 0 : Math.max(0, 2 - r.tries) * COST.clip)));
  const unsold = Math.max(0, stock - sold) * 2 * COST.clip, paused = +(c.results[0]?.v || 0) > now();
  return { left, owed, sold, unsold, paused, spare: left - owed - unsold, selling: env.CLIPS === 'yes' && env.OPEN === 'yes' && !!env.LINK_CLIP && !!env.STRIPE_WEBHOOK_SECRET && !paused && sold < stock && left - owed - unsold >= 0 };
}
// Books the cost of an ordinary picture or check before Google is asked, so requests that arrive together can't all use the same credit.
export async function book(env, mils, floor) {
  await spend(env, mils); const { spare } = await ledger(env);
  if (spare >= floor) return true;
  await spend(env, -mils); return false;
}
// Google said no, so nobody should be able to buy a video for the next half hour.
export const pause = (env) => env.DB.prepare("INSERT INTO settings(k,v) VALUES('clips_paused',?1) ON CONFLICT(k) DO UPDATE SET v=?1").bind(String(now() + 30 * MIN)).run();

export function clipTools({ mail, alarm, insist, linkSig, b64, unb64 }) {
  const row = (env, id) => env.DB.prepare('SELECT * FROM clips WHERE pic=?').bind(id).first();
  const head = (env) => ({ 'content-type': 'application/json', 'x-goog-api-key': env.GOOGLE_AI_KEY || '' });
  const base = (env) => env.GOOGLE_BASE || 'https://generativelanguage.googleapis.com';
  const clean = (t) => String(t).slice(0, 500).replace(/AIza[\w-]+|AQ\.[\w.-]+/g, '(key)').replace(/\s+/g, ' ');

  // The finished picture is 3:4 and the video is 9:16, so the picture gets more night sky above and below it.
  async function frame(env, id) {
    const full = await env.FILES.get('full:' + id, 'arrayBuffer'); if (!full) throw new Error('the finished picture is missing');
    const art = async (n) => { const r = await env.ASSETS.fetch('https://assets.local/instant/' + n); if (!r.ok) throw new Error(n + ' ' + r.status); return r.body; };
    const pic = env.IMAGES.input(new Blob([full]).stream()).transform({ width: 720, height: 960, fit: 'cover' });
    const out = await env.IMAGES.input(await art('sky.jpg')).draw(pic, { top: 160, left: 0 }).draw(env.IMAGES.input(await art('sky-edge.png')), { top: 0, left: 0 }).output({ format: 'image/jpeg', quality: 92 });
    return b64(await out.response().arrayBuffer());
  }

  async function start(env, id, test) {
    // The cost is written down before the order changes, so the credit never looks bigger than it is. It's taken back when nothing was charged.
    const cost = test === 1 ? 0 : COST.clip; if (cost) await spend(env, cost);
    // One caller wins this line, so a video can't be started, or paid for, twice.
    const c = await env.DB.prepare("UPDATE clips SET status='making',tries=tries+1,started=?1,job='' WHERE pic=?2 AND status='waiting' AND next<=?1 AND tries<2 RETURNING *").bind(now(), id).first(); if (!c) { if (cost) await spend(env, -cost); return; }
    // Nothing was charged: the try goes back and we come again a little later.
    const later = async (why, stop) => {
      const f = c.fails + 1;
      if (stop || f >= 12) { await failed(env, id, why); return spend(env, -cost); }
      await env.DB.prepare("UPDATE clips SET status='waiting',tries=tries-1,fails=?,next=?,note=? WHERE pic=? AND status='making'").bind(f, now() + Math.min(2 * f, 15) * MIN, clean(why), id).run();
      await spend(env, -cost);
      if (f >= 3 && !c.test) await alarm(env, 'clip:' + id, 'a paid video can’t be started', `Picture ${id}, Stripe checkout ${c.pay}.\nWe keep trying for about two hours. Nobody new can buy a video while this lasts.\n\n${clean(why)}`);
    };
    if (c.test === 1) return env.DB.prepare("UPDATE clips SET job='standin' WHERE pic=?").bind(id).run();
    let image; try { image = await frame(env, id); } catch (e) { return later(e.message, /missing/.test(e.message)); }
    const p = await env.DB.prepare('SELECT scene FROM pics WHERE id=?').bind(id).first(); if (!MOTION[p?.scene]) return later('no motion for this scene', true);
    let r, t; try {
      r = await fetch(`${base(env)}/v1beta/interactions`, { method: 'POST', headers: head(env), signal: AbortSignal.timeout(60000), body: JSON.stringify({ model: env.CLIP_MODEL, input: [{ type: 'image', data: image, mime_type: 'image/jpeg' }, { type: 'text', text: MOTION[p.scene] }], generation_config: { video_config: { task: 'image_to_video' } }, response_format: { type: 'video', duration: '6s', aspect_ratio: '9:16', resolution: '720p' }, background: true, store: true }) });
      t = await r.text();
    } catch (e) { console.log('clip start', String(e).slice(0, 200)); return; } // We can't tell whether Google got it. After ten minutes it counts as a used try.
    // A 500, 502 or 504 can hide a video that was made and charged, so it counts as a used try too. Only a clear no gives the try back.
    if ([500, 502, 504].includes(r.status)) { console.log('clip start', r.status); await pause(env); return; }
    if (!r.ok) { await pause(env); return later(`Google ${r.status} ${t}`); }
    let j = {}; try { j = JSON.parse(t); } catch { /* no job id: handled below */ }
    if (j.id) await env.DB.prepare("UPDATE clips SET job=? WHERE pic=? AND status='making'").bind(j.id, id).run();
  }

  // A try that Google may have charged gave no video. The second try is used by itself, and after that a person steps in.
  async function lost(env, c, why) {
    if (c.tries < 2) await env.DB.prepare("UPDATE clips SET status='waiting',next=0,note=? WHERE pic=? AND status IN ('making','saving')").bind(clean(why), c.pic).run();
    else await failed(env, c.pic, why);
  }
  async function failed(env, id, why) {
    const c = await env.DB.prepare("UPDATE clips SET status='failed',told=0,note=? WHERE pic=? AND status IN ('waiting','making','saving') RETURNING *").bind(clean(why), id).first(); if (c) await cry(env, c);
  }
  // Goes out on three different days, or until the order is refunded, however long our own mail is down.
  async function cry(env, c) {
    if (!c.test) await insist(env, 'clipfail:' + c.pic, 'a paid video couldn’t be made', `Picture ${c.pic}, Stripe checkout ${c.pay}, buyer ${c.email || 'unknown'}.\nWhat went wrong: ${c.note}\n\nThe buyer keeps the finished picture and was told that a person writes within a day. Make the video by hand, or refund the $4.99 in full in Stripe.`);
  }

  async function check(env, c) {
    const age = now() - c.started;
    if (!c.job) return age > 10 * MIN ? lost(env, c, 'Google never answered') : undefined;
    let data;
    if (c.job === 'standin') { if (age < 8000) return; const f = await fetch(env.STANDIN || env.SITE + '/scenes/earth-moves.mp4'); if (!f.ok) return; data = await f.arrayBuffer(); }
    else {
      const r = await fetch(`${base(env)}/v1beta/interactions/${encodeURIComponent(c.job)}`, { headers: head(env), signal: AbortSignal.timeout(60000) }).catch(() => null);
      if (!r?.ok) return age > 25 * MIN ? lost(env, c, 'Google lost it, ' + (r?.status || 'no answer')) : undefined;
      const j = await r.json(); if (j.status === 'in_progress' || j.status === 'queued') return age > 25 * MIN ? lost(env, c, 'it took too long') : undefined;
      const v = (j.steps || j.outputs || []).flatMap((s) => s.content || [s]).find((x) => x?.type === 'video' && (x.data || x.uri));
      if (j.status !== 'completed' || !v) return lost(env, c, `no video: ${j.status} ${JSON.stringify(j.error || '')}`);
      if (v.data) data = unb64(v.data);
      else { const u = new URL(v.uri); if (u.hostname !== new URL(base(env)).hostname) return lost(env, c, 'the video is somewhere else'); if (!u.pathname.endsWith(':download')) u.pathname += ':download'; u.searchParams.set('alt', 'media'); const f = await fetch(u, { headers: { 'x-goog-api-key': env.GOOGLE_AI_KEY } }); if (!f.ok) return age > 25 * MIN ? lost(env, c, 'download ' + f.status) : undefined; data = await f.arrayBuffer(); }
    }
    if (!(await env.DB.prepare("UPDATE clips SET status='saving',next=? WHERE pic=? AND status='making' AND job=? RETURNING pic").bind(now(), c.pic, c.job).first())) return;
    await env.FILES.put('clip:' + c.pic, data, { expirationTtl: 365 * 86400, metadata: { type: 'video/mp4' } });
    await env.DB.prepare("UPDATE clips SET status='ready',ready=?,told=0,fails=0,next=0,note='' WHERE pic=? AND status='saving'").bind(now(), c.pic).run();
    if (c.test === 2) await post(env, data);
    if (c.job !== 'standin') await fetch(`${base(env)}/v1beta/interactions/${encodeURIComponent(c.job)}`, { method: 'DELETE', headers: head(env) }).catch(() => {}); // we don't leave the pet's video at Google
  }

  async function tell(env, c) {
    if (!(await env.DB.prepare("UPDATE clips SET told=2,next=? WHERE pic=? AND told=0 AND status IN ('ready','failed') RETURNING pic").bind(now(), c.pic).first())) return;
    const link = `${env.SITE}/instant/#clip=${c.pic}.${await linkSig(env, c.pic)}`;
    const ok = !c.email ? true : c.status === 'ready'
      ? await mail(env, c.email, 'Your Cardflip video is ready', `Here is your moving video, about 6 seconds long:\n${link}\n\nThe link is private and works for a year. It’s made with AI, so please say so when someone might take it for real.\n\n${c.tries < 2 ? 'Not right? Press “Make it again, free” under My pictures on getcardflip.com within 14 days, in the same browser or after you log in with this email address. If it still isn’t right, reply to this email and we refund you.' : 'Still not right? Reply to this email and we refund you.'}\n\nCardflip`)
      : await mail(env, c.email, 'About your Cardflip video', 'We couldn’t make your moving video. We’re sorry.\n\nYour finished picture is yours to keep. A person will write to you within a day, and we either send you the video or refund your $4.99 in full. You don’t need to do anything.\n\nCardflip');
    if (ok) await env.DB.prepare('UPDATE clips SET told=1 WHERE pic=? AND told=2').bind(c.pic).run(); // if not, the clock tries again in five minutes
    else await alarm(env, 'clipmail:' + c.pic, 'a video buyer’s email doesn’t go out', `Picture ${c.pic}, Stripe checkout ${c.pay}, now “${c.status}”. We keep trying for three days. Check the address in Stripe.`);
  }

  // Takes one order as far as it can go right now. Safe to call from the page and from the clock at the same time.
  async function run(env, id) {
    let c = await row(env, id); if (!c) return null;
    if (c.status === 'saving' && c.next < now() - 3 * MIN) await env.DB.prepare("UPDATE clips SET status='making' WHERE pic=? AND status='saving' AND next=?").bind(id, c.next).run();
    if (c.status === 'waiting' && c.next <= now()) await start(env, id, c.test); else if (c.status === 'making') await check(env, c);
    c = await row(env, id); if (!c.told && (c.status === 'ready' || c.status === 'failed')) { await tell(env, c); c = await row(env, id); }
    return c;
  }
  async function runAll(env) {
    await env.DB.prepare('UPDATE clips SET told=0 WHERE told=2 AND next<? AND created>?').bind(now() - 5 * MIN, now() - 20 * 86400e3).run(); // an email that was cut off goes out again
    const rows = (await env.DB.prepare("SELECT pic FROM clips WHERE status IN ('waiting','making','saving') OR (told=0 AND status IN ('ready','failed')) LIMIT 10").all()).results;
    for (const { pic } of rows) { try { await run(env, pic); } catch (e) { console.log('clip', String(e).slice(0, 300)); } }
    for (const c of (await env.DB.prepare("SELECT pic,pay,status,note FROM clips WHERE test=0 AND status IN ('waiting','making','saving') AND ((again=0 AND created<?1) OR (again=1 AND started<?1))").bind(now() - 30 * MIN).all()).results) await alarm(env, 'cliplate:' + c.pic, 'a paid video isn’t finished after half an hour', `Picture ${c.pic}, Stripe checkout ${c.pay}, now “${c.status}”. ${c.note}`);
    for (const c of (await env.DB.prepare("SELECT * FROM clips WHERE test=0 AND status='failed' AND MAX(created,started)>?").bind(now() - 60 * 86400e3).all()).results) await cry(env, c);
  }
  async function again(env, id) {
    const c = await env.DB.prepare("UPDATE clips SET status='waiting',again=1,fails=0,next=0,told=0 WHERE pic=? AND status='ready' AND tries<2 AND ready>? RETURNING pic").bind(id, now() - KEEP).first();
    if (c) await run(env, id); return !!c;
  }
  // Our own one paid test: the real maker, one try only, not counted as a sale. The file is emailed to our inbox.
  async function trial(env, id) {
    if (!(await env.DB.prepare("INSERT OR IGNORE INTO settings(k,v) VALUES('trial:dog2','1') RETURNING k").first())) return null;
    await env.DB.prepare("INSERT INTO clips(pic,pay,status,tries,note,test,created) VALUES(?1,'trial','waiting',1,'',2,?2) ON CONFLICT(pic) DO UPDATE SET status='waiting',tries=1,fails=0,next=0,told=0,note='' WHERE test=2").bind(id, now()).run();
    return run(env, id);
  }
  const post = (env, data) => fetch(`${env.RESEND_BASE || 'https://api.resend.com'}/emails`, { method: 'POST', headers: { authorization: 'Bearer ' + env.RESEND_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ from: env.MAIL_FROM, to: ['contact@getcardflip.com'], subject: 'TEST, moving dog video', text: 'Our own test video.', attachments: [{ filename: 'dog-test.mp4', content: b64(data) }] }) }).then((r) => console.log('trial mail', r.status)).catch(() => {});
  // What the buyer's page may know.
  const view = (c) => (c ? { status: c.status, slow: c.fails > 0 || (c.status === 'making' && now() - c.started > 5 * MIN), has: !!c.ready, again: c.status === 'ready' && c.tries < 2 && c.ready > now() - KEEP } : null);
  return { run, runAll, trial, again, view, row, frame };
}
