#!/usr/bin/env node
/**
 * MotionGo MCP 服务器自测客户端。
 * 启动 server.js，用 JSON-RPC 依次发 initialize、tools/list、tools/call，
 * 建一个带关键帧的文本图层、导入代码动画、生成带货脚本，最后导出工程 JSON 并校验。
 * 用法：node test-client.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const projectFile = path.join(os.tmpdir(), 'motiongo-test-project.json');
try { fs.unlinkSync(projectFile); } catch (e) {}

const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
  env: Object.assign({}, process.env, { MOTIONGO_PROJECT_FILE: projectFile }),
  stdio: ['pipe', 'pipe', 'inherit'],
});

let buffer = '';
const pending = new Map();
let nextId = 1;

server.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => reject(new Error('超时：' + method)), 30000);
  });
}

function notify(method) {
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
}

function assert(cond, label) {
  if (!cond) throw new Error('断言失败：' + label);
  console.log('✓ ' + label);
}

async function callTool(name, args) {
  const res = await rpc('tools/call', { name, arguments: args || {} });
  assert(res.result && !res.result.isError, 'tools/call ' + name + ' 成功');
  return JSON.parse(res.result.content[0].text);
}

(async () => {
  try {
    const init = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'motiongo-test', version: '0.1.0' },
    });
    assert(init.result.serverInfo.name === 'motiongo', 'initialize 返回 serverInfo');
    notify('notifications/initialized');

    const list = await rpc('tools/list', {});
    const names = list.result.tools.map((t) => t.name);
    console.log('工具清单（' + names.length + ' 个）：' + names.join(', '));
    [
      'create_project', 'import_code_animation', 'create_layer', 'set_keyframe',
      'add_effect', 'apply_style_preset', 'ai_commerce_script', 'split_video',
      'add_transition', 'add_subtitles', 'apply_filter', 'export_video', 'get_project',
      'search_assets', 'get_asset', 'search_icons',
    ].forEach((n) => assert(names.includes(n), '工具存在：' + n));

    await callTool('create_project', { name: '自测工程', width: 1080, height: 1920, duration: 15 });

    const layerRes = await callTool('create_layer', {
      type: 'text', name: '主标题', text: '夏日上新', fontSize: 96, color: '#ffe600',
    });
    const layerId = layerRes.layer.id;

    await callTool('set_keyframe', {
      layer: layerId, property: 'position', time: 0, value: [540, 1100], easing: 'easeOutBack',
    });
    await callTool('set_keyframe', {
      layer: layerId, property: 'position', time: 0.6, value: [540, 960], easing: 'easeOutBack',
    });
    await callTool('add_effect', {
      layer: layerId, effect: 'particles',
      params: { count: 300, shape: 'heart', gravity: -260 },
    });

    // 钢笔路径层：自定义 anchors + Trim Paths 关键帧（原生格式）
    const pathRes = await callTool('create_layer', {
      type: 'path', name: '钢笔路径', color: '#2d8ceb', x: 540, y: 1200,
      anchors: [
        { x: -200, y: 40, ix: 0, iy: 0, ox: 60, oy: -60 },
        { x: 0, y: -80, ix: -60, iy: 60, ox: 60, oy: 60 },
        { x: 200, y: 30, ix: -60, iy: -55, ox: 0, oy: 0 },
      ],
      pathClosed: false, pathFill: false,
    });
    const pathId = pathRes.layer.id;
    await callTool('set_keyframe', { layer: pathId, property: 'draw', time: 0, value: 0, easing: 'easeOut' });
    await callTool('set_keyframe', { layer: pathId, property: 'draw', time: 2, value: 100, easing: 'easeInOut' });
    await callTool('set_keyframe', { layer: pathId, property: 'trimStart', time: 3, value: 20 });
    await callTool('set_keyframe', { layer: pathId, property: 'trimOffset', time: 0, value: 0, easing: 'linear' });
    await callTool('set_keyframe', { layer: pathId, property: 'trimOffset', time: 6, value: 360, easing: 'linear' });

    const importRes = await callTool('import_code_animation', {
      code: 'export const MyComp = () => (<AbsoluteFill style={{backgroundColor:"#101418"}}><div>连接未来</div><div>明德 敬业</div></AbsoluteFill>); // durationInFrames: 300, fps: 30',
      name: '代码导入测试',
    });
    assert(importRes.layers.length >= 2, '代码导入生成图层');
    assert(importRes.credits.mode === 'local', '本地模式积分注明未实际扣费');

    const scriptRes = await callTool('ai_commerce_script', {
      product: '便携榨汁杯', price: '¥99',
      selling_points: ['10 秒鲜榨', 'USB 充电', '一杯两用'],
    });
    assert(scriptRes.hooks.length === 3, '带货脚本生成 3 个钩子');

    await callTool('apply_style_preset', { preset: '霓虹夜店', seed: '夏日上新' });
    await callTool('add_transition', { time: 3, type: 'zoomBlur', duration: 0.5 });
    await callTool('add_subtitles', {
      subtitles: [{ start: 0, end: 2, text: '大家好，今天测评榨汁杯' }],
    });

    const exportRes = await callTool('export_video', { format: 'mp4', resolution: '1080p' });
    assert(exportRes.renderJob.width === 1080 && exportRes.renderJob.height === 1920,
      '竖屏渲染任务尺寸正确');

    const proj = await callTool('get_project', {});
    // 原生格式校验：根字段与网页编辑器一致，无旧格式字段
    assert(!('app' in proj.project) && !('transitions' in proj.project), '工程为原生格式（无 app/transitions 旧字段）');
    assert(proj.project.camera && proj.project.light && Array.isArray(proj.project.markers), '原生 camera/light/markers 齐全');
    assert(proj.project.layers.length >= 9, '工程图层数 >= 9（实际 ' + proj.project.layers.length + '）');
    const title = proj.project.layers.find((l) => l.name === '主标题');
    assert(title && title.keys.x.length === 2 && title.keys.y.length === 2, '主标题位置关键帧写入 keys.x/keys.y 分组');
    assert(title.keys.y[0].bezier.join(',') === '0.42,0,0.58,1' && !!title.keys.y[0].id, '关键帧带 id 与 bezier');
    assert(title.base && title.base.scale === 100 && title.base.draw === 100, 'base 静态值齐全');
    assert(!('transform' in title) && !('keyframes' in title) && !('inPoint' in title), '图层无旧格式字段');
    assert(title.effects.some((e) => e.type === 'particles' && e.params && e.colors && e.options), '主标题带原生结构粒子特效');
    const pen = proj.project.layers.find((l) => l.name === '钢笔路径');
    assert(pen && pen.type === 'path' && pen.anchors.length === 3, '钢笔路径层带 3 个自定义 anchors');
    assert(pen.anchors[1].ix === -60 && pen.path === '-200,40 0,-80 200,30', 'anchors 手柄与 path 字符串镜像同步');
    assert(pen.keys.draw.length === 2 && pen.keys.trimStart.length === 1 && pen.keys.trimOffset.length === 2, 'Trim Paths 三属性关键帧齐全');
    assert(Object.keys(pen.keys).length === 16 && Object.keys(pen.base).length === 16, 'keys/base 均为 16 属性');

    assert(fs.existsSync(projectFile), '工程 JSON 已写入本地文件：' + projectFile);
    const saved = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
    assert(saved.layers.length === proj.project.layers.length, '本地工程文件与内存一致');

    // Motionstyles 素材库（需联网；无网时警告跳过，不判自测失败）
    try {
      const assetRes = await callTool('search_assets', { query: 'torn paper', category: 'graphics', limit: 5 });
      assert(assetRes.results.length > 0, 'search_assets 搜到真实素材（' + assetRes.results.length + ' 项，首项：' + assetRes.results[0].title + '）');
      assert(assetRes.results.every((r) => typeof r.motiongoUsable === 'boolean' && r.availability), '素材结果带 MotionGo 可用性标注');
      const usable = assetRes.results.find((r) => r.motiongoUsable);
      if (usable) {
        const detail = await callTool('get_asset', { slug: usable.slug });
        assert(detail.asset.slug === usable.slug, 'get_asset 详情 slug 一致：' + usable.slug);
      }
      const iconRes = await callTool('search_icons', { query: 'shopping cart', set: 'lucide', limit: 5 });
      assert(iconRes.results.length > 0 && iconRes.results[0].svg.includes('<svg'), 'search_icons 返回 SVG 图标（' + iconRes.results.length + ' 个，首个：' + iconRes.results[0].name + '）');
    } catch (e) {
      console.log('⚠ Motionstyles 素材库测试跳过（可能无网络）：' + e.message);
    }

    console.log('\n全部自测通过。工程文件：' + projectFile);
    server.kill();
    process.exit(0);
  } catch (e) {
    console.error('自测失败：' + e.message);
    server.kill();
    process.exit(1);
  }
})();
