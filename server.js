#!/usr/bin/env node
/**
 * MotionGo Agent 插件 — MCP 服务器（stdio 传输）
 *
 * 让 Claude Code / Codex / Cursor 等 AI 客户端通过 MCP 协议操作 MotionGo 工程：
 * 建工程、导入代码动画、建图层、打关键帧、加特效、套风格预设、
 * 视频切段/转场/字幕/滤镜、导出工程与渲染任务。
 *
 * 数据格式（v0.2.0 起与网页编辑器统一；v0.3.0 新增 Motionstyles 免费素材库工具）：
 * 本地维护的工程 JSON 即 MotionGo 网页编辑器原生格式，导入零转换、关键帧不丢：
 * - 根对象：name/width/height/fps/duration/background/layers/camera/light/markers
 * - layers 最上层在前；时间秒；x/y 为图层中心像素；scale/opacity 百分数；
 *   rotation 角度；颜色 #rrggbb
 * - 每层带完整字段：base（16 属性静态值）+ keys（16 属性分组关键帧，
 *   每帧 {id,time,value,easing,bezier:[0.42,0,0.58,1]}）
 * - 路径层：anchors[] 每点 {x,y,ix,iy,ox,oy}（相对图层中心像素），
 *   path 字符串镜像、pathClosed、pathFill 同步维护
 * - Trim Paths：trimStart/draw 百分数 0-100，trimOffset 角度（可超 360）
 * 旧版调用方式仍兼容：position/inPoint/outPoint/cube3d/bounce 等别名自动映射。
 * 旧版插件工程文件（app/version/transform/keyframes 数组格式）载入时自动迁移。
 *
 * 运行模式：
 * - 本地模式（默认）：工程状态保存在本地 JSON 文件，可导出给 MotionGo 网页编辑器打开精修。
 * - 远程模式（预留）：配置环境变量 MOTIONGO_API_URL 与 MOTIONGO_API_KEY 后，
 *   每次扣积分的操作会先向远程服务校验账号积分。远程账号/积分/支付尚未接入，
 *   校验失败时在结果中如实注明，不会假装已扣费。
 *
 * 协议：MCP（Model Context Protocol），JSON-RPC 2.0，stdio 逐行传输。
 * 无第三方依赖，Node >= 18 即可运行。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SERVER_NAME = 'motiongo';
const SERVER_VERSION = '0.3.0';
const PROTOCOL_VERSION = '2024-11-05';

const API_URL = process.env.MOTIONGO_API_URL || '';
const API_KEY = process.env.MOTIONGO_API_KEY || '';
const PROJECT_FILE =
  process.env.MOTIONGO_PROJECT_FILE ||
  path.join(process.cwd(), 'motiongo-project.json');

// ---------------------------------------------------------------------------
// 原生格式常量（与网页编辑器 getMotionGoGuide / 原生 JSON 示例一致）
// ---------------------------------------------------------------------------

const KEY_PROPS = [
  'anchorX', 'anchorY', 'anchorZ',
  'x', 'y', 'z',
  'scale', 'scaleX', 'scaleY',
  'rotation', 'rotX', 'rotY',
  'opacity', 'trimStart', 'draw', 'trimOffset',
];

const EASINGS = [
  'linear', 'easeIn', 'easeOut', 'easeInOut', 'easeOutBack', 'easeInBack',
  'easeOutBounce', 'easeOutElastic', 'spring', 'bezier',
];
const EASING_ALIASES = { bounce: 'easeOutBounce', elastic: 'easeOutElastic' };

const LAYER_TYPES = [
  'text', 'rect', 'circle', 'triangle', 'star', 'ring', 'path',
  'cube', 'sphere', 'torus', 'model', 'null', 'solid', 'adjustment',
  'light', 'camera', 'video',
];
const TYPE_ALIASES = {
  shape: 'rect', cube3d: 'cube', sphere3d: 'sphere', torus3d: 'torus',
};

const EFFECT_TYPES = [
  'particles', 'godray', 'glow', 'glitch', 'rgbsplit', 'oldfilm', 'crt',
  'lensflare', 'shockwave', 'twist', 'bulge', 'motionblur', 'zoomblur',
  'saber', 'grade',
];
const EFFECT_ALIASES = {
  rgbSplit: 'rgbsplit', oldFilm: 'oldfilm', lensFlare: 'lensflare',
  motionBlur: 'motionblur', zoomBlur: 'zoomblur',
};

const TRANSITION_TYPES = ['dissolve', 'push', 'zoomblur', 'flash', 'slideup'];
const TRANSITION_ALIASES = {
  crossDissolve: 'dissolve', zoomBlur: 'zoomblur', flashWhite: 'flash',
  wipe: 'slideup',
};

// 编辑器给每个图层统一补齐的默认路径（非 path 层也带这组字段）
const DEFAULT_ANCHORS = [
  { x: -260, y: 60, ix: 0, iy: 0, ox: 65, oy: -65 },
  { x: -130, y: -70, ix: -65, iy: 65, ox: 65, oy: 55 },
  { x: 0, y: 40, ix: -65, iy: -55, ox: 65, oy: -65 },
  { x: 130, y: -90, ix: -65, iy: 65, ox: 65, oy: 60 },
  { x: 260, y: 30, ix: -65, iy: -60, ox: 0, oy: 0 },
];

let idSeq = 0;
function genId() {
  idSeq += 1;
  const rand = Math.random().toString(36).slice(2, 6);
  return 'id-' + Date.now().toString(36) + '-' + idSeq + '-' + rand;
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeEasing(easing) {
  const e = EASING_ALIASES[easing] || easing || 'easeOut';
  return EASINGS.includes(e) ? e : 'easeOut';
}

function normalizeAnchors(anchors) {
  if (!Array.isArray(anchors) || !anchors.length) return null;
  return anchors.map((a) => {
    if (Array.isArray(a)) {
      // 简写 [x, y] 或 [x, y, ix, iy, ox, oy]
      return {
        x: num(a[0], 0), y: num(a[1], 0),
        ix: num(a[2], 0), iy: num(a[3], 0),
        ox: num(a[4], 0), oy: num(a[5], 0),
      };
    }
    a = a || {};
    return {
      x: num(a.x, 0), y: num(a.y, 0),
      ix: num(a.ix, 0), iy: num(a.iy, 0),
      ox: num(a.ox, 0), oy: num(a.oy, 0),
    };
  });
}

function anchorsToPathString(anchors) {
  return anchors.map((a) => a.x + ',' + a.y).join(' ');
}

function parsePathString(str) {
  if (typeof str !== 'string' || !str.trim()) return null;
  const pts = str.trim().split(/\s+/).map((pair) => {
    const [x, y] = pair.split(',').map(Number);
    return { x: num(x, 0), y: num(y, 0), ix: 0, iy: 0, ox: 0, oy: 0 };
  });
  return pts.length ? pts : null;
}

function emptyKeys() {
  const keys = {};
  KEY_PROPS.forEach((p) => { keys[p] = []; });
  return keys;
}

function defaultBase(x, y) {
  return {
    anchorX: 0, anchorY: 0, anchorZ: 0,
    x, y, z: 0,
    scale: 100, scaleX: 100, scaleY: 100,
    rotation: 0, rotX: 0, rotY: 0,
    opacity: 100, trimStart: 0, draw: 100, trimOffset: 0,
  };
}

function makeKeyframe(time, value, easing, bezier, id) {
  return {
    id: id || genId(),
    time: num(time, 0),
    value: num(value, 0),
    easing: normalizeEasing(easing),
    bezier: Array.isArray(bezier) && bezier.length === 4
      ? bezier.map((n) => num(n, 0))
      : [0.42, 0, 0.58, 1],
  };
}

// 把一个关键帧写入 keys 分组（同属性同时刻覆盖，按时间排序）
function putKeyframe(layer, prop, time, value, easing, bezier, id) {
  if (!KEY_PROPS.includes(prop)) return null;
  const kf = makeKeyframe(time, value, easing, bezier, id);
  layer.keys[prop] = layer.keys[prop].filter((k) => k.time !== kf.time);
  layer.keys[prop].push(kf);
  layer.keys[prop].sort((a, b) => a.time - b.time);
  return kf;
}

// 旧式 property 名 -> 原生属性列表（position/scale/anchor 为二维，拆成两个属性）
function expandProperty(property, value) {
  switch (property) {
    case 'position':
      return Array.isArray(value)
        ? [['x', value[0]], ['y', value[1]]]
        : [['x', value]];
    case 'anchor':
      return Array.isArray(value)
        ? [['anchorX', value[0]], ['anchorY', value[1]]]
        : [['anchorX', value]];
    case 'scale':
      return Array.isArray(value)
        ? [['scaleX', value[0]], ['scaleY', value[1]]]
        : [['scale', value]];
    default:
      return KEY_PROPS.includes(property) ? [[property, value]] : [];
  }
}

// ---------------------------------------------------------------------------
// 工程状态（原生格式，本地维护，可直接导入网页编辑器）
// ---------------------------------------------------------------------------

let project = null;

function newProject(opts) {
  opts = opts || {};
  return {
    name: opts.name || '未命名工程',
    width: num(opts.width, 1920),
    height: num(opts.height, 1080),
    fps: num(opts.fps, 30),
    duration: num(opts.duration, 10), // 秒
    background: opts.background || '#000000',
    layers: [], // 最上层在前
    camera: { yaw: -18, pitch: 10, zoom: 100 },
    light: { angle: -35, intensity: 100 },
    markers: [],
  };
}

// 按原生格式造一个完整图层（字段与编辑器读回的示例逐一对应）
function makeLayer(opts) {
  opts = opts || {};
  ensureProject();
  const type = TYPE_ALIASES[opts.type] || (LAYER_TYPES.includes(opts.type) ? opts.type : 'rect');
  const fontSize = num(opts.fontSize, 97);
  const text = opts.text != null ? String(opts.text) : '';

  let width = num(opts.width, NaN);
  let height = num(opts.height, NaN);
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    if (type === 'solid' || type === 'video' || type === 'adjustment') {
      width = project.width; height = project.height;
    } else if (type === 'path') {
      width = 900; height = 420;
    } else if (type === 'text') {
      width = Math.max(240, Math.round(Math.max(text.length, 1) * fontSize * 1.05));
      height = Math.round(fontSize * 2.7);
    } else if (type === 'star' || type === 'circle' || type === 'ring') {
      width = 180; height = 180;
    } else {
      width = 400; height = 400;
    }
  }

  const pos = Array.isArray(opts.position) ? opts.position : null;
  const base = defaultBase(
    num(opts.x, pos ? num(pos[0], project.width / 2) : project.width / 2),
    num(opts.y, pos ? num(pos[1], project.height / 2) : project.height / 2)
  );
  // 旧式 transform 兼容
  const tr = opts.transform || {};
  if (Array.isArray(tr.position)) { base.x = num(tr.position[0], base.x); base.y = num(tr.position[1], base.y); }
  if (Array.isArray(tr.anchor)) { base.anchorX = num(tr.anchor[0], 0); base.anchorY = num(tr.anchor[1], 0); }
  if (Array.isArray(tr.scale)) { base.scaleX = num(tr.scale[0], 100); base.scaleY = num(tr.scale[1], 100); }
  else if (tr.scale != null) base.scale = num(tr.scale, 100);
  if (tr.rotation != null) base.rotation = num(tr.rotation, 0);
  if (tr.opacity != null) base.opacity = num(tr.opacity, 100);
  // 直接传的静态值
  ['z', 'scale', 'scaleX', 'scaleY', 'rotation', 'rotX', 'rotY', 'opacity',
    'anchorX', 'anchorY', 'anchorZ', 'trimStart', 'draw', 'trimOffset',
  ].forEach((p) => { if (opts[p] != null) base[p] = num(opts[p], base[p]); });
  if (opts.base && typeof opts.base === 'object') {
    KEY_PROPS.forEach((p) => { if (opts.base[p] != null) base[p] = num(opts.base[p], base[p]); });
  }

  const anchors =
    normalizeAnchors(opts.anchors) ||
    parsePathString(opts.path) ||
    DEFAULT_ANCHORS.map((a) => Object.assign({}, a));

  const layer = {
    id: opts.id || genId(),
    name: opts.name || defaultLayerName(type),
    type,
    text,
    color: opts.color || '#ffffff',
    fontSize,
    width,
    height,
    radius: num(opts.radius, type === 'path' ? 10 : 24),
    visible: opts.visible !== false,
    locked: opts.locked === true,
    threeD: opts.threeD === true || ['cube', 'sphere', 'torus', 'model'].includes(type),
    parentId: opts.parentId || null,
    mask: opts.mask || 'none',
    path: anchorsToPathString(anchors),
    anchors,
    pathClosed: opts.pathClosed === true,
    pathFill: opts.pathFill !== false,
    lightType: opts.lightType || 'point',
    lightIntensity: num(opts.lightIntensity, 110),
    coneAngle: num(opts.coneAngle, 55),
    falloff: num(opts.falloff, 50),
    model: opts.model || null,
    videoKey: opts.videoKey || '',
    videoName: opts.videoName || (type === 'video' && opts.source ? String(opts.source) : ''),
    videoDuration: num(opts.videoDuration, 0),
    videoOffset: num(opts.videoOffset, num(opts.sourceOffset, 0)),
    speed: num(opts.speed, 1),
    volume: num(opts.volume, 100),
    muted: opts.muted === true,
    waveform: Array.isArray(opts.waveform) ? opts.waveform : [],
    transitionIn: opts.transitionIn || null,
    transitionOut: opts.transitionOut || null,
    tracking: Array.isArray(opts.tracking) ? opts.tracking : [],
    start: num(opts.start, num(opts.inPoint, 0)),
    end: num(opts.end, num(opts.outPoint, project.duration)),
    base,
    keys: emptyKeys(),
    effects: [],
  };

  // 原生 keys 分组（导入时原样保留 id/easing/bezier）
  if (opts.keys && typeof opts.keys === 'object') {
    KEY_PROPS.forEach((prop) => {
      (Array.isArray(opts.keys[prop]) ? opts.keys[prop] : []).forEach((k) => {
        putKeyframe(layer, prop, k.time, k.value, k.easing, k.bezier, k.id);
      });
    });
  }
  // 简写/旧式 keyframes：对象 {prop:[[time,value,easing?],...]} 或数组 [{property,time,value,easing}]
  if (Array.isArray(opts.keyframes)) {
    opts.keyframes.forEach((k) => {
      expandProperty(k.property, k.value).forEach(([prop, value]) =>
        putKeyframe(layer, prop, k.time, value, k.easing, k.bezier));
    });
  } else if (opts.keyframes && typeof opts.keyframes === 'object') {
    Object.entries(opts.keyframes).forEach(([property, list]) => {
      (Array.isArray(list) ? list : []).forEach((item) => {
        if (Array.isArray(item)) {
          expandProperty(property, item[1]).forEach(([prop, value]) =>
            putKeyframe(layer, prop, item[0], value, item[2]));
        } else if (item && typeof item === 'object') {
          expandProperty(property, item.value).forEach(([prop, value]) =>
            putKeyframe(layer, prop, item.time, value, item.easing, item.bezier));
        }
      });
    });
  }
  // 特效（原生 {id,type,params,colors,options}）
  if (Array.isArray(opts.effects)) {
    opts.effects.forEach((fx) => layer.effects.push(normalizeEffect(fx)));
  }
  return layer;
}

function normalizeEffect(fx) {
  fx = fx || {};
  const type = EFFECT_ALIASES[fx.type] || fx.type || 'glow';
  return {
    id: fx.id || genId(),
    type,
    params: fx.params || {},
    colors: Array.isArray(fx.colors) ? fx.colors : [],
    options: fx.options || (fx.enabled === false ? { enabled: false } : {}),
  };
}

// 新图层加到最上层（layers[0]）；批量导入时整块保持原顺序压到顶部
function addLayer(opts) {
  ensureProject();
  const layer = makeLayer(opts);
  project.layers.unshift(layer);
  saveProject();
  return layer;
}

function addLayersBlock(list) {
  ensureProject();
  const layers = list.map((l) => makeLayer(l));
  project.layers = layers.concat(project.layers);
  saveProject();
  return layers;
}

function ensureProject() {
  if (!project) {
    // 尝试从本地文件恢复上次工程（原生格式直接用，旧插件格式自动迁移）
    try {
      if (fs.existsSync(PROJECT_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(PROJECT_FILE, 'utf8'));
        if (parsed && Array.isArray(parsed.layers)) {
          project = migrateProject(parsed);
          return project;
        }
      }
    } catch (e) {
      // 文件损坏则新建，不阻塞启动
    }
    project = newProject({});
  }
  return project;
}

// 任意来源的工程对象 -> 原生格式（旧插件格式/简写 JSON 都在这里归一）
function migrateProject(data) {
  const p = newProject(data);
  if (data.camera && typeof data.camera === 'object') {
    p.camera = {
      yaw: num(data.camera.yaw, p.camera.yaw),
      pitch: num(data.camera.pitch, p.camera.pitch),
      zoom: num(data.camera.zoom, p.camera.zoom),
    };
  }
  if (data.light && typeof data.light === 'object') {
    p.light = {
      angle: num(data.light.angle, p.light.angle),
      intensity: num(data.light.intensity, p.light.intensity),
    };
  }
  if (Array.isArray(data.markers)) p.markers = data.markers;
  project = p; // makeLayer 依赖当前工程尺寸
  p.layers = (data.layers || []).map((l) => makeLayer(l));
  // 旧格式 transitions 数组 -> 落到对应图层的 transitionIn/Out
  if (Array.isArray(data.transitions)) {
    data.transitions.forEach((tr) => applyTransition(p, tr.time, tr.type, tr.duration));
  }
  return p;
}

function saveProject() {
  if (!project) return null;
  try {
    fs.writeFileSync(PROJECT_FILE, JSON.stringify(project, null, 2), 'utf8');
    return PROJECT_FILE;
  } catch (e) {
    return null;
  }
}

function findLayer(idOrName) {
  ensureProject();
  return (
    project.layers.find((l) => l.id === idOrName) ||
    project.layers.find((l) => l.name === idOrName) ||
    null
  );
}

function countKeyframes(layer) {
  return KEY_PROPS.reduce((sum, p) => sum + layer.keys[p].length, 0);
}

// 在交界时间把转场写到图层原生字段 transitionOut/transitionIn 上
function applyTransition(p, time, type, duration) {
  const nativeType = TRANSITION_ALIASES[type] || type;
  const dur = num(duration, 0.5);
  const applied = [];
  p.layers.forEach((layer) => {
    if (Math.abs(layer.end - time) <= dur) {
      layer.transitionOut = { type: nativeType, duration: dur };
      applied.push(layer.name + '（出）');
    }
    if (Math.abs(layer.start - time) <= dur && layer.start > 0) {
      layer.transitionIn = { type: nativeType, duration: dur };
      applied.push(layer.name + '（入）');
    }
  });
  return { type: nativeType, duration: dur, applied };
}

// ---------------------------------------------------------------------------
// 积分（设计稿：本地模式只估算并注明，远程校验为预留接口）
// ---------------------------------------------------------------------------

const CREDIT_COST = {
  create_project: 0,
  import_code_animation: 2,
  create_layer: 0,
  set_keyframe: 0,
  add_effect: 0,
  apply_style_preset: 1,
  split_video: 1,
  add_transition: 1,
  add_subtitles: 2,
  apply_filter: 1,
  export_video: 5,
  get_project: 0,
  ai_commerce_script: 3,
  search_assets: 0,
  get_asset: 0,
  search_icons: 0,
};

async function checkCredits(toolName) {
  const cost = CREDIT_COST[toolName] || 0;
  if (cost === 0) return { cost: 0, mode: 'free', note: '免费操作，不扣积分。' };
  if (!API_URL || !API_KEY) {
    return {
      cost,
      mode: 'local',
      note:
        '本地模式：本次操作按设计应扣 ' + cost +
        ' 积分，但远程账号/积分服务尚未接入，未实际扣费。配置 MOTIONGO_API_URL 与 MOTIONGO_API_KEY 后将走远程校验。',
    };
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(API_URL.replace(/\/$/, '') + '/credits/charge', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + API_KEY,
      },
      body: JSON.stringify({ tool: toolName, cost }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      return {
        cost,
        mode: 'remote',
        note: '远程积分校验返回 HTTP ' + res.status + '，未确认扣费，请检查账号余额与 API 配置。',
      };
    }
    const data = await res.json().catch(() => ({}));
    return {
      cost,
      mode: 'remote',
      note: '已扣 ' + cost + ' 积分' + (data.balance != null ? '，余额 ' + data.balance + ' 积分。' : '。'),
    };
  } catch (e) {
    return {
      cost,
      mode: 'remote',
      note: '远程积分服务不可达（' + e.message + '），未实际扣费。',
    };
  }
}

// ---------------------------------------------------------------------------
// 代码动画导入（JSON 精确导入原生/简写/旧格式；Remotion/JSX/GSAP 尽力解析）
// ---------------------------------------------------------------------------

function importCodeAnimation(code, name) {
  ensureProject();
  const trimmed = String(code || '').trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const data = JSON.parse(trimmed);
      const layers = Array.isArray(data) ? data : data.layers;
      if (Array.isArray(layers)) {
        if (!Array.isArray(data)) {
          if (data.width) project.width = num(data.width, project.width);
          if (data.height) project.height = num(data.height, project.height);
          if (data.fps) project.fps = num(data.fps, project.fps);
          if (data.duration) project.duration = num(data.duration, project.duration);
          if (data.background) project.background = data.background;
          if (data.camera) project.camera = Object.assign({}, project.camera, data.camera);
          if (data.light) project.light = Object.assign({}, project.light, data.light);
          if (Array.isArray(data.markers)) project.markers = data.markers;
          if (data.name && !name) name = data.name;
        }
        if (name) project.name = name;
        // 原生/简写/旧格式统一经 makeLayer 归一，keys/anchors 原样保留
        const created = addLayersBlock(layers);
        if (!Array.isArray(data) && Array.isArray(data.transitions)) {
          data.transitions.forEach((tr) =>
            applyTransition(project, tr.time, tr.type, tr.duration));
          saveProject();
        }
        return { mode: 'json', layers: created };
      }
    } catch (e) {
      // 不是合法 JSON，继续走代码解析
    }
  }

  const src = String(code || '');
  const durMatch = src.match(/durationInFrames\s*[:=]\s*(\d+)/);
  const fpsMatch = src.match(/\bfps\s*[:=]\s*(\d+)/);
  if (fpsMatch) project.fps = parseInt(fpsMatch[1], 10);
  if (durMatch) {
    project.duration = Math.max(1, Math.round(parseInt(durMatch[1], 10) / project.fps));
  }
  if (name) project.name = name;

  const colors = [];
  const colorRe = /#[0-9a-fA-F]{6}\b/g;
  let m;
  while ((m = colorRe.exec(src)) && colors.length < 8) {
    if (!colors.includes(m[0])) colors.push(m[0]);
  }

  const texts = [];
  const textRe = /["'`]([^"'`\n]{2,40})["'`]/g;
  while ((m = textRe.exec(src)) && texts.length < 12) {
    const t = m[1].trim();
    if (/^[\w\-./]+$/.test(t) && !/[\u4e00-\u9fa5]/.test(t)) continue;
    if (texts.includes(t)) continue;
    texts.push(t);
  }

  const created = [];
  created.push(addLayer({
    type: 'solid', name: '背景',
    color: colors[0] || '#101418',
    width: project.width, height: project.height,
  }));
  texts.forEach((t, i) => {
    const start = Math.min(i * 0.4, Math.max(0, project.duration - 1));
    const y = project.height / 2 + (i - (texts.length - 1) / 2) * 90;
    created.push(addLayer({
      type: 'text',
      name: t.slice(0, 20),
      text: t,
      fontSize: i === 0 ? 72 : 44,
      color: colors[i + 1] || '#ffffff',
      start,
      x: project.width / 2,
      y,
      keyframes: {
        opacity: [[start, 0, 'easeOut'], [start + 0.5, 100, 'easeOut']],
        y: [[start, y + 40, 'easeOut'], [start + 0.5, y, 'easeOut']],
      },
    }));
  });

  saveProject();
  return { mode: 'code', layers: created, colors, texts };
}

// ---------------------------------------------------------------------------
// 风格预设（15 种 MG 风格：换色 + 入场缓动重排）
// ---------------------------------------------------------------------------

const STYLE_PRESETS = {
  霓虹夜店: { colors: ['#0b0221', '#ff2e88', '#00e5ff', '#ffe600'], easing: 'easeOutBack' },
  奶油手账: { colors: ['#fff6e9', '#3a2e2a', '#e88ca0', '#7fb069'], easing: 'easeOut' },
  商务蓝灰: { colors: ['#0f1c2e', '#ffffff', '#3e92cc', '#9fb3c8'], easing: 'easeInOut' },
  国潮红金: { colors: ['#7a0c0c', '#f5d76e', '#ffffff', '#c0392b'], easing: 'easeOutBack' },
  清新薄荷: { colors: ['#e8f8f0', '#14453d', '#2ec4b6', '#ffbf69'], easing: 'easeOut' },
  极简黑白: { colors: ['#000000', '#ffffff', '#888888', '#dddddd'], easing: 'easeInOut' },
  糖果波普: { colors: ['#fff0f6', '#ff5d8f', '#ffd166', '#06d6a0'], easing: 'easeOutBounce' },
  赛博故障: { colors: ['#050505', '#00ff9d', '#ff003c', '#00c2ff'], easing: 'linear' },
  复古胶片: { colors: ['#2b2118', '#e8d8b7', '#c97b4a', '#8a3324'], easing: 'easeInOut' },
  科技粒子: { colors: ['#030b1a', '#4cc9f0', '#7209b7', '#ffffff'], easing: 'easeOut' },
  暖阳市集: { colors: ['#fff3e0', '#6d3b1f', '#f08c21', '#d64545'], easing: 'easeOutBack' },
  深海探险: { colors: ['#012a4a', '#a9d6e5', '#2a9d8f', '#f4a261'], easing: 'easeInOut' },
  樱花物语: { colors: ['#fff5f7', '#5c374c', '#faa4bd', '#a8dadc'], easing: 'easeOut' },
  工业硬核: { colors: ['#1a1a1a', '#f5f5f5', '#ffb703', '#8ecae6'], easing: 'easeOut' },
  梦幻星云: { colors: ['#160b2e', '#c77dff', '#ff9e00', '#90e0ef'], easing: 'easeInOut' },
};

function applyStylePreset(presetName, seed) {
  ensureProject();
  const preset = STYLE_PRESETS[presetName];
  if (!preset) {
    throw new Error(
      '未知风格预设：' + presetName + '。可用：' + Object.keys(STYLE_PRESETS).join('、')
    );
  }
  project.background = preset.colors[0];
  let textIdx = 0;
  project.layers.forEach((layer) => {
    if (layer.type === 'solid') layer.color = preset.colors[0];
    if (layer.type === 'text') {
      layer.color = preset.colors[1 + (textIdx % (preset.colors.length - 1))];
      textIdx += 1;
      KEY_PROPS.forEach((prop) => {
        layer.keys[prop].forEach((kf) => {
          if (kf.time <= layer.start + 0.6) kf.easing = preset.easing;
        });
      });
    }
  });
  saveProject();
  return { preset: presetName, colors: preset.colors, easing: preset.easing, seed: seed || null };
}

// ---------------------------------------------------------------------------
// 带货脚本（本地规则生成：3 个前 3 秒钩子 + 秒级分镜图层）
// ---------------------------------------------------------------------------

function aiCommerceScript(args) {
  ensureProject();
  const product = args.product || '商品';
  const price = args.price || '';
  const points = (args.selling_points || []).filter(Boolean);
  const vertical = args.vertical !== false;
  if (vertical) {
    project.width = 1080;
    project.height = 1920;
  }
  project.duration = Math.max(project.duration, 15);
  project.name = product + ' 带货短片';

  const hooks = [
    '别再乱买了！' + product + '才是真的香',
    '3 秒看懂：' + product + '凭什么火',
    (price ? price + ' 就能拿下？' : '这个价格认真的吗？') + product + '实测来了',
  ];

  const created = [];
  created.push(addLayer({
    type: 'solid', name: '背景', color: '#111111',
    width: project.width, height: project.height,
  }));
  created.push(addLayer({
    type: 'text', name: '钩子', text: hooks[0],
    fontSize: 84, color: '#ffe600',
    start: 0, end: 3,
    x: project.width / 2, y: project.height * 0.3,
    keyframes: { scale: [[0, 60, 'easeOutBack'], [0.4, 100, 'easeOutBack']] },
  }));
  const shots = points.length ? points : ['核心卖点一', '核心卖点二', '使用场景展示'];
  shots.forEach((p, i) => {
    const start = 3 + i * 3;
    created.push(addLayer({
      type: 'text', name: '卖点' + (i + 1), text: p,
      fontSize: 64, color: '#ffffff',
      start, end: start + 3,
      x: project.width / 2, y: project.height * 0.72,
      keyframes: { opacity: [[start, 0, 'easeOut'], [start + 0.3, 100, 'easeOut']] },
    }));
    project.markers.push({ time: start, label: '镜头' + (i + 1) + '：' + p });
  });
  const ctaStart = 3 + shots.length * 3;
  created.push(addLayer({
    type: 'text', name: 'CTA',
    text: (price ? price + ' · ' : '') + '点击下方链接下单',
    fontSize: 72, color: '#ff2e88',
    start: ctaStart, end: ctaStart + 3,
    x: project.width / 2, y: project.height * 0.5,
  }));
  project.duration = ctaStart + 3;
  // 背景层铺满全程
  created[0].end = project.duration;
  saveProject();
  return { hooks, layers: created.map((l) => l.name), duration: project.duration };
}


// ---------------------------------------------------------------------------
// Motionstyles 免费素材库（公开 API，无账号无密钥；免费项可商用不用署名）
// ---------------------------------------------------------------------------

const MOTIONSTYLES_API = 'https://www.motionstyles.com/api';
const USABLE_FORMATS = ['png', 'jpg', 'jpeg', 'svg', 'otf', 'ttf', 'wav', 'mp3', 'mp4', 'mov', 'webp', 'gif', 'obj'];
const ADOBE_FORMATS = ['aep', 'prproj', 'mogrt', 'psd', 'pat', 'abr', 'atn', 'ai', 'indd'];

function annotateAsset(a) {
  const formats = (a.formats || []).map((f) => String(f).toLowerCase());
  const usable = formats.filter((f) => USABLE_FORMATS.includes(f));
  const adobe = formats.filter((f) => ADOBE_FORMATS.includes(f));
  let availability;
  if (usable.length) availability = 'MotionGo 可用（' + usable.join('/') + '）';
  else if (adobe.length) availability = '需 AE/Adobe 软件，MotionGo 不可用（' + adobe.join('/') + '）';
  else availability = '格式未知，请看详情确认';
  return {
    slug: a.slug, title: a.title, category: a.category, types: a.types,
    creator: a.creator, price: a.price, formats, fileSize: a.file_size,
    imageUrl: a.image_url, preview: a.preview || null,
    pageUrl: a.page_url, downloadUrl: a.download_url || null,
    motiongoUsable: usable.length > 0, availability,
    description: a.description ? String(a.description).slice(0, 200) : undefined,
  };
}

async function motionstylesGet(pathname) {
  let res;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    res = await fetch(MOTIONSTYLES_API + pathname, {
      headers: { Accept: 'application/json', 'User-Agent': 'MotionGo-Agent-Plugin/0.3.0' },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
  } catch (e) {
    throw new Error('连不上 Motionstyles 素材库（' + e.message + '）。请检查网络后重试，工程本身不受影响。');
  }
  if (res.status === 429) {
    throw new Error('Motionstyles 限速了（下载限 20 次/分钟、60 次/小时）。等一会儿再搜，或缩小关键词。');
  }
  if (res.status === 404) throw new Error('Motionstyles 上没找到这个素材（404），检查 slug 是否拼对。');
  if (!res.ok) throw new Error('Motionstyles 接口返回 HTTP ' + res.status + '，稍后再试。');
  return res.json();
}

async function searchAssets(args) {
  if (!args.query) throw new Error('缺少参数 query（搜索关键词，英文效果更好，如 noise / torn paper）');
  const qs = new URLSearchParams({ q: String(args.query) });
  if (args.category) qs.set('category', String(args.category));
  const data = await motionstylesGet('/assets?' + qs.toString());
  let results = (data.results || []).map(annotateAsset);
  // MotionGo 可用的排前面
  results.sort((a, b) => (b.motiongoUsable ? 1 : 0) - (a.motiongoUsable ? 1 : 0));
  const limit = Math.min(Math.max(num(args.limit, 10), 1), 30);
  results = results.slice(0, limit);
  return {
    message: '在 Motionstyles 免费素材库搜到 ' + results.length + ' 项（MotionGo 可用的排在前面）。免费项可商用不用署名；不可转售文件本身、不可用于训练模型。下载限速 20 次/分钟、60 次/小时，只下当前工程需要的。',
    query: args.query, category: args.category || null,
    hasMore: !!data.has_more, licenseUrl: data.license_url || 'https://www.motionstyles.com/license',
    results,
  };
}

async function getAsset(args) {
  if (!args.slug) throw new Error('缺少参数 slug（search_assets 结果里的 slug）');
  const data = await motionstylesGet('/assets/' + encodeURIComponent(String(args.slug)));
  const asset = annotateAsset(data.asset || data);
  if (data.files) asset.files = data.files;
  if ((data.asset || data).files) asset.files = (data.asset || data).files;
  return {
    message: '素材详情：' + asset.title + '。' + asset.availability + '。免费项可商用不用署名，不可转售文件本身。',
    asset,
  };
}

async function searchIcons(args) {
  if (!args.query) throw new Error('缺少参数 query（图标关键词，英文，如 shopping cart）');
  const qs = new URLSearchParams({ q: String(args.query) });
  if (args.set) qs.set('set', String(args.set));
  const data = await motionstylesGet('/icons?' + qs.toString());
  const limit = Math.min(Math.max(num(args.limit, 10), 1), 30);
  const results = (data.results || []).slice(0, limit).map((i) => ({
    name: i.name, set: i.set, setName: i.set_name, license: i.license,
    svgUrl: i.svg_url, svg: i.svg,
  }));
  return {
    message: '搜到 ' + results.length + ' 个免费 SVG 图标（共 ' + (data.total != null ? data.total : results.length) + ' 个匹配）。图标用 currentColor 上色，可直接把 svg 代码用作图层素材。',
    query: args.query, set: args.set || null, total: data.total, results,
  };
}

// ---------------------------------------------------------------------------
// 工具定义（tools/list）
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'create_project',
    description: '新建一个 MotionGo 工程（合成），设置名称、分辨率、帧率、时长和背景色。工程为网页编辑器原生格式，之后的操作都作用于当前工程。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '工程名称' },
        width: { type: 'number', description: '合成宽度（像素），默认 1920；竖屏带货用 1080' },
        height: { type: 'number', description: '合成高度（像素），默认 1080；竖屏带货用 1920' },
        fps: { type: 'number', description: '帧率，默认 30' },
        duration: { type: 'number', description: '时长（秒），默认 10' },
        background: { type: 'string', description: '背景色，如 #000000' },
      },
    },
  },
  {
    name: 'import_code_animation',
    description:
      '一键导入代码动画：粘贴 Remotion/JSX/GSAP 代码或 MotionGo 工程 JSON（原生/简写/旧插件格式均可），解析成时间轴上可编辑的图层与关键帧，原生 keys/anchors 原样保留不丢帧。导入后用户只需在 MotionGo 网页编辑器里改文字、颜色、拖关键帧，实时预览。扣 2 积分（本地模式仅估算）。',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '要导入的代码或 JSON 全文' },
        name: { type: 'string', description: '导入后工程名称（可选）' },
      },
      required: ['code'],
    },
  },
  {
    name: 'create_layer',
    description:
      '在当前工程新建一个图层（加到最上层）。类型与网页编辑器一致：text/rect/circle/triangle/star/ring/path（钢笔路径）/cube/sphere/torus/model/null/solid/adjustment/light/camera/video（旧别名 shape/cube3d 等仍可用）。path 类型可传 anchors 自定义顶点。免费操作。',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          description: '图层类型',
          enum: LAYER_TYPES.concat(Object.keys(TYPE_ALIASES)),
        },
        name: { type: 'string', description: '图层名称' },
        text: { type: 'string', description: '文本图层的文字内容' },
        color: { type: 'string', description: '颜色 #rrggbb，如 #ff2e88' },
        fontSize: { type: 'number', description: '文本字号（像素）' },
        width: { type: 'number', description: '图层宽度（像素）' },
        height: { type: 'number', description: '图层高度（像素）' },
        radius: { type: 'number', description: '圆角半径（像素）' },
        source: { type: 'string', description: '视频图层的本地文件路径或 URL（存入 videoName）' },
        start: { type: 'number', description: '入点（秒），原生字段 start' },
        end: { type: 'number', description: '出点（秒），原生字段 end' },
        inPoint: { type: 'number', description: '入点别名（兼容旧调用）' },
        outPoint: { type: 'number', description: '出点别名（兼容旧调用）' },
        x: { type: 'number', description: '图层中心 x（像素）' },
        y: { type: 'number', description: '图层中心 y（像素）' },
        position: {
          type: 'array', items: { type: 'number' },
          description: '图层中心位置 [x, y]（像素，兼容旧调用）',
        },
        rotation: { type: 'number', description: '旋转（角度）' },
        scale: { type: 'number', description: '等比缩放（百分数，100=原始）' },
        scaleX: { type: 'number', description: '横向缩放（百分数）' },
        scaleY: { type: 'number', description: '纵向缩放（百分数）' },
        opacity: { type: 'number', description: '不透明度（百分数）' },
        anchors: {
          type: 'array',
          description: 'path 图层自定义顶点：[{x,y,ix,iy,ox,oy}]，坐标相对图层中心像素，ix/iy 入手柄、ox/oy 出手柄（相对锚点）；也可简写 [[x,y],...]',
          items: { type: 'object' },
        },
        pathClosed: { type: 'boolean', description: '路径是否闭合' },
        pathFill: { type: 'boolean', description: '路径是否填充，默认 true' },
        parentId: { type: 'string', description: '父级图层 id' },
        threeD: { type: 'boolean', description: '3D 图层开关' },
        base: { type: 'object', description: '原生 base 静态值（16 属性，可只传要改的）' },
        keyframes: {
          type: 'object',
          description: '简写关键帧 {属性:[[time,value,easing?],...]}，如 {"draw":[[0,0,"easeOut"],[2,100]]}',
        },
      },
      required: ['type'],
    },
  },
  {
    name: 'set_keyframe',
    description:
      '给指定图层的属性打一个关键帧，写入原生 keys 分组。属性与网页编辑器一致：anchorX/anchorY/anchorZ/x/y/z/scale/scaleX/scaleY/rotation/rotX/rotY/opacity/trimStart/draw/trimOffset（Trim Paths：trimStart/draw 百分数 0-100，trimOffset 角度）。旧别名 position/scale([x,y])/anchor 仍可用。缓动：linear/easeIn/easeOut/easeInOut/easeOutBack/easeInBack/easeOutBounce/easeOutElastic/spring/bezier。免费操作。',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { type: 'string', description: '图层 id 或名称' },
        property: {
          type: 'string',
          description: '属性名',
          enum: KEY_PROPS.concat(['position', 'anchor']),
        },
        time: { type: 'number', description: '关键帧时间（秒）' },
        value: { description: '关键帧数值：原生属性用数字；position/anchor/scale 二维别名用 [x,y]' },
        easing: { type: 'string', description: '缓动类型，默认 easeOut' },
        bezier: {
          type: 'array', items: { type: 'number' },
          description: '贝塞尔控制点 [x1,y1,x2,y2]，默认 [0.42,0,0.58,1]',
        },
      },
      required: ['layer', 'property', 'time', 'value'],
    },
  },
  {
    name: 'add_effect',
    description:
      '给图层添加特效（原生特效类型）：particles 粒子（Particular 式）、saber 能量描边、glow 发光、godray 体积光、glitch 故障、rgbsplit 色差、oldfilm 胶片颗粒、crt、lensflare 镜头光晕、shockwave 冲击波、twist 扭曲、bulge 膨胀、motionblur 运动模糊、zoomblur 缩放模糊、grade 调色。params/colors/options 与网页编辑器 addEffect 一致。免费操作。',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { type: 'string', description: '图层 id 或名称' },
        effect: {
          type: 'string', description: '特效类型',
          enum: EFFECT_TYPES.concat(Object.keys(EFFECT_ALIASES)),
        },
        params: { type: 'object', description: '特效参数（可选），如粒子 {"count":300,"shape":"heart","gravity":-260}' },
        colors: { type: 'array', description: '特效颜色列表（可选）' },
        options: { type: 'object', description: '特效选项（可选）' },
      },
      required: ['layer', 'effect'],
    },
  },
  {
    name: 'apply_style_preset',
    description:
      '一键套用 MG 风格预设（15 种：霓虹夜店、奶油手账、商务蓝灰、国潮红金、清新薄荷、极简黑白、糖果波普、赛博故障、复古胶片、科技粒子、暖阳市集、深海探险、樱花物语、工业硬核、梦幻星云）：换配色与入场缓动，保留图层结构。seed 为创意种子词（可选）。扣 1 积分（本地模式仅估算）。',
    inputSchema: {
      type: 'object',
      properties: {
        preset: { type: 'string', description: '风格预设名称' },
        seed: { type: 'string', description: '创意种子词，如「夏日上新」（可选）' },
      },
      required: ['preset'],
    },
  },
  {
    name: 'ai_commerce_script',
    description:
      'AI 带货脚本：输入品名、价格带、核心卖点，生成 3 个前 3 秒钩子和秒级分镜，并直接在时间轴建好钩子大字、卖点花字、结尾 CTA 图层（默认竖屏 9:16）。扣 3 积分（本地模式仅估算）。',
    inputSchema: {
      type: 'object',
      properties: {
        product: { type: 'string', description: '商品名称' },
        price: { type: 'string', description: '价格带，如「¥99」' },
        selling_points: {
          type: 'array', items: { type: 'string' },
          description: '核心卖点列表',
        },
        vertical: { type: 'boolean', description: '是否竖屏 9:16，默认 true' },
      },
      required: ['product'],
    },
  },
  {
    name: 'split_video',
    description:
      '把视频图层在指定时间切成两段（AI 剪片切段），尾段 videoOffset 自动续上。扣 1 积分（本地模式仅估算）。',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { type: 'string', description: '视频图层 id 或名称' },
        time: { type: 'number', description: '切分时间（秒）' },
      },
      required: ['layer', 'time'],
    },
  },
  {
    name: 'add_transition',
    description:
      '在片段交界处添加转场，写入图层原生 transitionIn/transitionOut：dissolve 溶解 / push 推拉 / zoomblur 缩放模糊 / flash 闪白 / slideup 上滑（旧别名 crossDissolve/flashWhite/wipe 仍可用）。扣 1 积分（本地模式仅估算）。',
    inputSchema: {
      type: 'object',
      properties: {
        time: { type: 'number', description: '转场中心时间（秒）' },
        type: {
          type: 'string', description: '转场类型',
          enum: TRANSITION_TYPES.concat(Object.keys(TRANSITION_ALIASES)),
        },
        duration: { type: 'number', description: '转场时长（秒），默认 0.5' },
      },
      required: ['time', 'type'],
    },
  },
  {
    name: 'add_subtitles',
    description:
      '批量生成字幕图层：传入带时间段的字幕列表，逐条建为底部字幕文本层。扣 2 积分（本地模式仅估算）。',
    inputSchema: {
      type: 'object',
      properties: {
        subtitles: {
          type: 'array',
          description: '字幕列表',
          items: {
            type: 'object',
            properties: {
              start: { type: 'number', description: '开始时间（秒）' },
              end: { type: 'number', description: '结束时间（秒）' },
              text: { type: 'string', description: '字幕文字' },
            },
            required: ['start', 'end', 'text'],
          },
        },
      },
      required: ['subtitles'],
    },
  },
  {
    name: 'apply_filter',
    description:
      '给图层套调色滤镜预设（写入原生 grade 特效）：cinematic 电影感 / fresh 清新 / warm 暖阳 / mono 黑白 / vintage 复古。扣 1 积分（本地模式仅估算）。',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { type: 'string', description: '图层 id 或名称' },
        filter: {
          type: 'string', description: '滤镜名称',
          enum: ['cinematic', 'fresh', 'warm', 'mono', 'vintage'],
        },
      },
      required: ['layer', 'filter'],
    },
  },
  {
    name: 'export_video',
    description:
      '导出视频渲染任务：生成渲染规格（分辨率/帧率/格式）与工程文件路径。本地模式不直接渲染，请在 MotionGo 网页编辑器打开工程用 Mediabunny 导出 MP4，或配置远程渲染服务。高清无水印导出扣 5 积分（本地模式仅估算）。',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', description: '格式：mp4 / webm，默认 mp4' },
        resolution: { type: 'string', description: '分辨率：720p / 1080p / 4k，默认 1080p' },
        fps: { type: 'number', description: '帧率，默认用工程帧率' },
      },
    },
  },
  {
    name: 'get_project',
    description:
      '读取当前工程：返回网页编辑器原生格式的完整工程 JSON（layers 最上层在前，keys 按属性分组），可直接保存后在 MotionGo 网页编辑器零转换导入打开，关键帧不丢。免费操作。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'search_assets',
    description:
      '搜索 Motionstyles 免费素材库（900+ 模板/图形/字体/音乐/音效，无账号无密钥）：关键词搜索，返回标题、格式、预览图、下载链接，并标注 MotionGo 是否可用（png/jpg/svg/字体/音频/mp4 可用；aep/psd 等需 AE，标注不可用并排在后面）。免费项可商用不用署名，不可转售文件本身。免费操作。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词，英文效果更好，如 noise / torn paper / swoosh' },
        category: { type: 'string', description: '可选分类，如 graphics / fonts / music / sfx / video' },
        limit: { type: 'number', description: '返回条数，默认 10，最多 30' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_asset',
    description:
      '查看 Motionstyles 某个素材的详情（含压缩包内文件列表、格式、下载链接与 MotionGo 可用性标注）。slug 来自 search_assets 结果。免费操作。',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: '素材 slug' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'search_icons',
    description:
      '搜索 21000+ 免费开源 SVG 图标（Lucide/Tabler/Phosphor/Material Symbols 等）：返回图标名、所属集、license、SVG 代码与链接，可直接用作图层素材，currentColor 上色。免费操作。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '图标关键词，英文，如 shopping cart / play / arrow' },
        set: { type: 'string', description: '可选图标集，如 lucide / tabler / phosphor' },
        limit: { type: 'number', description: '返回条数，默认 10，最多 30' },
      },
      required: ['query'],
    },
  },
];

// ---------------------------------------------------------------------------
// 工具执行（tools/call）
// ---------------------------------------------------------------------------

async function callTool(name, args) {
  args = args || {};
  const credit = await checkCredits(name);
  let result;

  switch (name) {
    case 'create_project': {
      project = newProject(args);
      saveProject();
      result = {
        message: '已新建工程「' + project.name + '」（原生格式）',
        project: summarize(),
        file: PROJECT_FILE,
      };
      break;
    }
    case 'import_code_animation': {
      if (!args.code) throw new Error('缺少参数 code');
      ensureProject();
      const r = importCodeAnimation(args.code, args.name);
      result = {
        message:
          '导入完成（' + (r.mode === 'json' ? 'JSON 精确导入' : '代码尽力解析') +
          '），新建 ' + r.layers.length + ' 个图层。工程为原生格式，打开 MotionGo 网页编辑器导入工程文件即可精修，关键帧不丢。',
        layers: r.layers.map((l) => ({ id: l.id, name: l.name, type: l.type })),
        file: PROJECT_FILE,
      };
      break;
    }
    case 'create_layer': {
      ensureProject();
      const layer = addLayer(args);
      result = { message: '已创建图层「' + layer.name + '」', layer: briefLayer(layer) };
      break;
    }
    case 'set_keyframe': {
      const layer = findLayer(args.layer);
      if (!layer) throw new Error('找不到图层：' + args.layer);
      const expanded = expandProperty(args.property, args.value);
      if (!expanded.length) {
        throw new Error(
          '不支持的属性：' + args.property + '。可用：' + KEY_PROPS.join('/') + '/position/anchor'
        );
      }
      const written = expanded.map(([prop, value]) =>
        putKeyframe(layer, prop, args.time, value, args.easing, args.bezier));
      saveProject();
      result = {
        message:
          '已给图层「' + layer.name + '」的 ' + args.property +
          ' 在 ' + args.time + ' 秒打关键帧（写入 keys.' +
          expanded.map(([p]) => p).join(' / keys.') + '）',
        keyframes: written,
      };
      break;
    }
    case 'add_effect': {
      const layer = findLayer(args.layer);
      if (!layer) throw new Error('找不到图层：' + args.layer);
      const fx = normalizeEffect({
        type: args.effect, params: args.params,
        colors: args.colors, options: args.options,
      });
      layer.effects.push(fx);
      saveProject();
      result = { message: '已给图层「' + layer.name + '」添加特效 ' + fx.type, effect: fx };
      break;
    }
    case 'apply_style_preset': {
      const r = applyStylePreset(args.preset, args.seed);
      result = { message: '已套用风格预设「' + args.preset + '」', preset: r };
      break;
    }
    case 'ai_commerce_script': {
      const r = aiCommerceScript(args);
      result = {
        message: '带货脚本已生成并建好时间轴图层，共 ' + r.duration + ' 秒',
        hooks: r.hooks,
        layers: r.layers,
        file: PROJECT_FILE,
      };
      break;
    }
    case 'split_video': {
      const layer = findLayer(args.layer);
      if (!layer) throw new Error('找不到图层：' + args.layer);
      if (args.time <= layer.start || args.time >= layer.end) {
        throw new Error(
          '切分时间 ' + args.time + ' 不在图层区间 [' + layer.start + ', ' + layer.end + '] 内'
        );
      }
      const tail = JSON.parse(JSON.stringify(layer));
      tail.id = genId();
      tail.name = layer.name + '（后段）';
      tail.start = args.time;
      tail.videoOffset = (layer.videoOffset || 0) + (args.time - layer.start);
      // 尾段特效换新 id，避免与头段重复
      tail.effects.forEach((fx) => { fx.id = genId(); });
      KEY_PROPS.forEach((p) => tail.keys[p].forEach((k) => { k.id = genId(); }));
      layer.end = args.time;
      const idx = project.layers.indexOf(layer);
      project.layers.splice(idx, 0, tail); // 尾段压在头段之上
      saveProject();
      result = {
        message: '已在 ' + args.time + ' 秒切分图层「' + layer.name + '」',
        head: briefLayer(layer),
        tail: briefLayer(tail),
      };
      break;
    }
    case 'add_transition': {
      ensureProject();
      const r = applyTransition(project, args.time, args.type, args.duration);
      if (!r.applied.length) {
        project.markers.push({
          time: args.time,
          label: '转场 ' + r.type + '（' + r.duration + 's，未找到交界图层）',
        });
      }
      saveProject();
      result = {
        message: r.applied.length
          ? '已在 ' + args.time + ' 秒添加转场 ' + r.type + '，写入：' + r.applied.join('、')
          : '已在 ' + args.time + ' 秒记录转场 ' + r.type +
            '，但该时间附近没有图层入/出点，已记为场景标记，导入后请手动指定片段',
        transition: r,
      };
      break;
    }
    case 'add_subtitles': {
      ensureProject();
      const created = (args.subtitles || []).map((s, i) =>
        addLayer({
          type: 'text',
          name: '字幕' + (i + 1),
          text: s.text,
          fontSize: 42,
          color: '#ffffff',
          start: s.start,
          end: s.end,
          x: project.width / 2,
          y: project.height * 0.88,
        })
      );
      result = {
        message: '已生成 ' + created.length + ' 条字幕图层',
        subtitles: created.map((l) => ({ name: l.name, start: l.start, end: l.end })),
      };
      break;
    }
    case 'apply_filter': {
      const layer = findLayer(args.layer);
      if (!layer) throw new Error('找不到图层：' + args.layer);
      const fx = normalizeEffect({ type: 'grade', params: { preset: args.filter } });
      layer.effects.push(fx);
      saveProject();
      result = {
        message: '已给图层「' + layer.name + '」套用滤镜 ' + args.filter + '（原生 grade 特效）',
        effect: fx,
      };
      break;
    }
    case 'export_video': {
      ensureProject();
      saveProject();
      const resMap = { '720p': [1280, 720], '1080p': [1920, 1080], '4k': [3840, 2160] };
      const vertical = project.height > project.width;
      let dims = resMap[args.resolution || '1080p'] || resMap['1080p'];
      if (vertical) dims = [dims[1], dims[0]];
      result = {
        message:
          '渲染任务已生成。本地模式不直接渲染：请在 MotionGo 网页编辑器打开工程文件（原生格式零转换导入），用渲染队列（Mediabunny）导出 MP4；配置远程渲染服务后可云端导出。',
        renderJob: {
          format: args.format || 'mp4',
          width: dims[0],
          height: dims[1],
          fps: args.fps || project.fps,
          duration: project.duration,
          projectFile: PROJECT_FILE,
        },
      };
      break;
    }
    case 'get_project': {
      ensureProject();
      result = { project, file: PROJECT_FILE };
      break;
    }
    case 'search_assets': {
      result = await searchAssets(args);
      break;
    }
    case 'get_asset': {
      result = await getAsset(args);
      break;
    }
    case 'search_icons': {
      result = await searchIcons(args);
      break;
    }
    default:
      throw new Error('未知工具：' + name);
  }

  result.credits = credit;
  return result;
}

function defaultLayerName(type) {
  const names = {
    text: '文本图层', rect: '形状图层', circle: '圆形图层',
    triangle: '三角形图层', star: '星形图层', ring: '圆环图层',
    path: '形状图层', solid: '纯色图层', null: '空对象',
    adjustment: '调整图层', light: '灯光', camera: '摄像机',
    video: '视频图层', cube: '3D 立方体', sphere: '3D 球体',
    torus: '3D 圆环体', model: '3D 模型',
  };
  return names[type] || '图层';
}

function briefLayer(layer) {
  return {
    id: layer.id,
    name: layer.name,
    type: layer.type,
    start: layer.start,
    end: layer.end,
    inPoint: layer.start, // 兼容旧调用方读取
    outPoint: layer.end,
    keyframes: countKeyframes(layer),
    effects: (layer.effects || []).map((e) => e.type),
  };
}

function summarize() {
  ensureProject();
  return {
    name: project.name,
    width: project.width,
    height: project.height,
    fps: project.fps,
    duration: project.duration,
    layers: project.layers.map(briefLayer),
  };
}

// ---------------------------------------------------------------------------
// MCP / JSON-RPC 2.0 over stdio
// ---------------------------------------------------------------------------

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleMessage(msg) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case 'initialize': {
        sendResult(id, {
          protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
        break;
      }
      case 'notifications/initialized':
      case 'notifications/cancelled': {
        break;
      }
      case 'ping': {
        if (!isNotification) sendResult(id, {});
        break;
      }
      case 'tools/list': {
        sendResult(id, { tools: TOOLS });
        break;
      }
      case 'tools/call': {
        const toolName = params && params.name;
        const toolArgs = (params && params.arguments) || {};
        if (!TOOLS.some((t) => t.name === toolName)) {
          sendError(id, -32602, '未知工具：' + toolName);
          break;
        }
        try {
          const data = await callTool(toolName, toolArgs);
          sendResult(id, {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            isError: false,
          });
        } catch (e) {
          sendResult(id, {
            content: [{ type: 'text', text: '错误：' + e.message }],
            isError: true,
          });
        }
        break;
      }
      default: {
        if (!isNotification) sendError(id, -32601, '不支持的方法：' + method);
      }
    }
  } catch (e) {
    if (!isNotification) sendError(id, -32603, '内部错误：' + e.message);
  }
}

function main() {
  ensureProject();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (e) {
      sendError(null, -32700, 'JSON 解析失败');
      return;
    }
    handleMessage(msg);
  });
  process.stderr.write(
    'MotionGo MCP 服务器已启动 v' + SERVER_VERSION + '（' +
      (API_URL && API_KEY ? '远程模式' : '本地模式') +
      '，原生格式），工程文件：' + PROJECT_FILE + '\n'
  );
}

if (require.main === module) {
  main();
}

module.exports = { TOOLS, callTool, CREDIT_COST, STYLE_PRESETS, KEY_PROPS };
