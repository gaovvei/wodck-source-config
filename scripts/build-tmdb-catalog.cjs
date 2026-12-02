#!/usr/bin/env node
'use strict';
/* 发布端生成 TMDB 电影目录。只读令牌从环境变量来，只随请求发给 api.themoviedb.org。
   任一分区取数失败 / 结果明显残缺 / 版本不比线上新，都以非零退出，绝不写输出文件。 */
const fs = require('node:fs/promises');
const path = require('node:path');

const API = 'https://api.themoviedb.org/3';
const CATEGORIES = [
  ['trending', '每日热门', '/trending/movie/day'],
  ['now', '正在上映', '/movie/now_playing'],
  ['top', '高分电影', '/movie/top_rated'],
  ['action', '动作', '/discover/movie?with_genres=28'],
  ['comedy', '喜剧', '/discover/movie?with_genres=35'],
  ['scifi', '科幻', '/discover/movie?with_genres=878'],
  ['animation', '动画', '/discover/movie?with_genres=16'],
  ['drama', '剧情', '/discover/movie?with_genres=18'],
];
const KEYS = CATEGORIES.map(([key]) => key);
const MIN_ITEMS = 8;
const TOKEN = String(process.env.TMDB_READ_TOKEN || '').trim();
const log = (stage, message) => console.log(`[tmdb-catalog][${stage}] ${message}`);
const fail = (stage, message) => { log('FAIL', `${stage}: ${message}`); throw Error(`${stage}: ${message}`); };

async function get(route, token) {
  const url = new URL(API + route);
  url.searchParams.set('language', 'zh-CN');
  const response = await fetch(url.href, {
    headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error(`TMDB HTTP ${response.status}`);
  return response.json();
}
const clean = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const image = (value) => /^\/[A-Za-z0-9._-]+\.(?:jpg|png)$/i.test(value || '') ? value : '';
function toCard(data) {
  if (!data || data.adult || !/^[1-9][0-9]{0,11}$/.test(String(data.id || ''))) return null;
  const title = clean(data.title, 180) || clean(data.original_title, 180);
  if (!title || !image(data.poster_path)) return null;
  return {
    id: String(data.id), title, original_title: clean(data.original_title, 180),
    release_date: clean(data.release_date, 10), overview: clean(data.overview, 4000),
    poster_path: image(data.poster_path), backdrop_path: image(data.backdrop_path),
    vote_average: Number(data.vote_average) || 0, vote_count: Number(data.vote_count) || 0,
    imdb_id: /^tt[0-9]{4,}$/.test(data.imdb_id || '') ? data.imdb_id : '',
    homepage: /^https:\/\//i.test(data.homepage || '') ? clean(data.homepage, 300) : '',
    runtime: Math.max(0, Math.floor(Number(data.runtime) || 0)),
    genres: (Array.isArray(data.genres) ? data.genres : []).slice(0, 10)
      .map((g) => clean(g && g.name, 40)).filter(Boolean),
  };
}
function validate(catalog) {
  if (catalog.version !== 1) fail('validate', '格式版本不是 1');
  if (!Number.isFinite(catalog.at) || catalog.at <= 0 || catalog.at > Date.now() + 15 * 60 * 1000)
    fail('validate', '目录时间无效');
  const keys = (catalog.rows || []).map((row) => row.key);
  if (keys.length !== KEYS.length || KEYS.some((key) => !keys.includes(key)))
    fail('validate', `分区不完整：${keys.join(',')}`);
  const ids = new Map();
  for (const row of catalog.rows) {
    if (!Array.isArray(row.items) || row.items.length < MIN_ITEMS)
      fail('validate', `${row.key} 只有 ${(row.items || []).length} 条，少于 ${MIN_ITEMS}`);
    let withPoster = 0;
    for (const item of row.items) {
      if (!/^[1-9][0-9]{0,11}$/.test(String(item.id || ''))) fail('validate', `${row.key} 有非法编号`);
      if (!clean(item.title, 180)) fail('validate', `${row.key}/${item.id} 缺片名`);
      if (!image(item.poster_path)) fail('validate', `${row.key}/${item.id} 缺海报`);
      else withPoster++;
      if (item.release_date && !/^\d{4}-\d{2}-\d{2}$/.test(item.release_date)) fail('validate', `${row.key}/${item.id} 日期异常`);
      if (item.imdb_id && !/^tt[0-9]{4,}$/.test(item.imdb_id)) fail('validate', `${row.key}/${item.id} IMDb 异常`);
      if (typeof item.runtime !== 'number' || item.runtime < 0) fail('validate', `${row.key}/${item.id} 片长异常`);
      if (typeof item.overview !== 'string' || item.overview.length > 4000) fail('validate', `${row.key}/${item.id} 简介异常`);
      if (ids.has(String(item.id) + '@' + row.key)) fail('validate', `${row.key} 内编号重复 ${item.id}`);
      ids.set(String(item.id) + '@' + row.key, item.id);
    }
    if (withPoster / row.items.length < 0.9) fail('validate', `${row.key} 海报覆盖率不足`);
    log('validate', `${row.key} ${row.items.length} 条通过`);
  }
  log('validate', `共 ${ids.size} 条目录项，8 个分区通过`);
}

async function build(token) {
  const rows = [];
  const seen = new Map();
  for (let i = 0; i < CATEGORIES.length; i += 2) {
    const pair = CATEGORIES.slice(i, i + 2);
    const results = await Promise.all(pair.map(async ([key, , route]) => {
      let body;
      try { body = await get(route, token); }
      catch (error) { fail('fetch:' + key, error.message); }
      const items = (Array.isArray(body.results) ? body.results : []).map(toCard).filter(Boolean).slice(0, 16);
      items.forEach((item) => seen.set(item.id, item));
      log('fetch', `${key} ${items.length} 条`);
      return { key, items };
    }));
    rows.push(...results);
  }
  /* 补齐片长、IMDb 与类型：补取失败只保留榜单卡，不整批作废；失败阶段写进日志。 */
  const ids = [...seen.keys()];
  for (let i = 0; i < ids.length; i += 4) {
    await Promise.all(ids.slice(i, i + 4).map(async (id) => {
      try {
        const full = toCard(await get('/movie/' + id, token));
        if (full && full.id === id) seen.set(id, full);
      } catch (error) { log('enrich:' + id, error.message); }
    }));
  }
  /* 详情资料按需消费：只进 details 账，不塞进列表卡。失败只记阶段，旧目录仍能读。 */
  const details = {};
  for (let i = 0; i < ids.length; i += 4) {
    await Promise.all(ids.slice(i, i + 4).map(async (id) => {
      const card = seen.get(id) || {};
      const links = [{ name: 'TMDB', url: 'https://www.themoviedb.org/movie/' + encodeURIComponent(id) }];
      if (card.imdb_id) links.push({ name: 'IMDb', url: 'https://www.imdb.com/title/' + encodeURIComponent(card.imdb_id) + '/' });
      if (card.homepage) links.push({ name: '官方网站', url: card.homepage });
      const entry = { directors: [], actors: [], similar: [], links };
      try {
        const credits = await get('/movie/' + id + '/credits', token);
        entry.directors = (Array.isArray(credits.crew) ? credits.crew : [])
          .filter((p) => String(p.job || '') === 'Director').map((p) => clean(p.name, 80)).filter(Boolean).slice(0, 4);
        entry.actors = (Array.isArray(credits.cast) ? credits.cast : [])
          .map((p) => ({ name: clean(p.name, 80), role: clean(p.character, 80) || '演员',
            photo: /^\/[A-Za-z0-9._-]+\.(?:jpg|png)$/i.test(p.profile_path || '') ? p.profile_path : '' }))
          .filter((p) => p.name).slice(0, 12);
      } catch (error) { log('credits:' + id, error.message); }
      try {
        const similar = await get('/movie/' + id + '/similar', token);
        entry.similar = (Array.isArray(similar.results) ? similar.results : []).map(toCard).filter(Boolean).slice(0, 8);
      } catch (error) { log('similar:' + id, error.message); }
      details[id] = entry;
    }));
  }
  const catalog = { version: 1, at: Date.now(),
    rows: rows.map((row) => ({ key: row.key, items: row.items.map((card) => seen.get(card.id) || card) })),
    details };
  validate(catalog);
  return catalog;
}

async function main() {
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(TOKEN) || TOKEN.length > 4096)
    fail('token', '缺少格式有效的 TMDB_READ_TOKEN');
  const output = path.resolve(process.argv[2] || 'tmdb-catalog.json');
  const previousPath = path.resolve('tmdb-catalog.json');
  let previous = null;
  try { previous = JSON.parse(await fs.readFile(previousPath, 'utf8')); }
  catch { log('previous', '没有线上目录，将做首次发布'); }
  const catalog = await build(TOKEN);
  if (previous && Number(previous.at) >= catalog.at) fail('version', '新目录时间不比线上更新，拒绝覆盖');
  await fs.writeFile(output, JSON.stringify(catalog) + '\n', { mode: 0o644 });
  log('write', `${path.basename(output)} · ${catalog.rows.reduce((n, r) => n + r.items.length, 0)} 条`);
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
