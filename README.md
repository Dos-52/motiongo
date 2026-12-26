# MotionGo Agent 插件

让 AI 直接帮你干活的 MotionGo 插件：装进 Claude Code、Codex 或 Cursor，
你说一句话，AI 就通过插件在 MotionGo 工程里建图层、打关键帧、导入代码动画、
生成带货脚本、剪视频。你打开 MotionGo 网页编辑器，只做精修。

主打：**中文带货短片、MG 动画、代码动画一键导入**。
模式对标 ChatCut：插件免费，AI 干活扣积分，手动精修免费（计费为设计稿，见 `docs/积分计费设计.md`）。

## 数据格式：与网页编辑器已统一（v0.2.0）

插件产出的工程 JSON 就是 MotionGo 网页编辑器的**原生格式**，导入零转换、关键帧不丢：

- 根对象：`name/width/height/fps/duration/background/layers/camera/light/markers`，
  `layers` 最上层在前；时间秒，`x/y` 为图层中心像素，`scale/opacity` 百分数，
  `rotation` 角度，颜色 `#rrggbb`。
- 每层带完整字段：`base`（16 属性静态值）+ `keys`（16 属性分组关键帧，
  每帧 `{id,time,value,easing,bezier}`）。可打帧属性：
  `anchorX/anchorY/anchorZ/x/y/z/scale/scaleX/scaleY/rotation/rotX/rotY/opacity/trimStart/draw/trimOffset`。
- 钢笔路径：`create_layer` 用 `type:"path"` + `anchors:[{x,y,ix,iy,ox,oy}]`
  自定义顶点（坐标相对图层中心），`path` 字符串镜像、`pathClosed/pathFill` 自动同步；
  `set_keyframe` 支持 Trim Paths 三属性 `trimStart/draw`（百分数 0-100）、
  `trimOffset`（角度，可超 360）。
- 转场写入图层原生 `transitionIn/transitionOut`，滤镜写入原生 `grade` 特效，
  特效结构为 `{id,type,params,colors,options}`。
- 旧调用方式兼容：`position/inPoint/outPoint/shape/cube3d/bounce/crossDissolve`
  等别名自动映射到原生字段；旧版插件工程文件载入时自动迁移为原生格式。
- `test-native-project.json` 是含钢笔路径层（自定义 anchors + Trim 关键帧）的
  原生格式测试工程，可直接导入网页编辑器验证。

## 安装

### 前提

- Node.js **18 或更高版本**（终端输入 `node --version` 检查；没有就去 nodejs.org 装 LTS 版）。
- 一个支持 MCP 的 AI 客户端：Claude Code / Codex / Cursor 任选其一。

### 步骤

1. 解压 `motiongo-agent-plugin.zip` 到任意文件夹，记住路径，
   例如 `D:/motiongo-agent-plugin` 或 `~/motiongo-agent-plugin`。
2. 按你的 AI 客户端选一份配置（在 `configs/` 文件夹里），
   把里面的 `/你的路径/` 换成上一步的实际路径：
   - **Claude Code**：`configs/claude-code.mcp.json` 的内容合并到项目根目录 `.mcp.json`，
     或运行命令 `claude mcp add motiongo -- node /你的路径/motiongo-agent-plugin/server.js`
   - **Codex**：`configs/codex-config.toml` 的内容追加到 `~/.codex/config.toml`
   - **Cursor**：`configs/cursor-mcp.json` 的内容合并到 `~/.muse/mcp.json`
     （或项目里的 `.muse/mcp.json`）
3. 重启 AI 客户端，在工具列表里应能看到 `motiongo` 的 16 个工具。
4. 先自测一下插件本身：在插件文件夹里运行 `node test-client.js`，
   看到「全部自测通过」说明服务器正常。

无需 `npm install`：服务器零第三方依赖。

## 使用示例（直接对 AI 说）

- 「用 MotionGo 新建一个竖屏工程，给便携榨汁杯做一条带货短片，卖点是 10 秒鲜榨、USB 充电，价格 99。」
- 「把这段 Remotion 代码导入 MotionGo，变成可编辑图层。」（然后把代码粘贴给 AI）
- 「给主标题图层打位置关键帧，从下方 40 像素弹入，0.6 秒到位，用 easeOutBack。」
- 「给标题加粒子特效，300 颗爱心形状，向上飘。」
- 「套用霓虹夜店风格预设，种子词夏日上新。」
- 「把视频在第 3 秒和第 6 秒切开，交界处加缩放模糊转场，再按这份文案生成字幕。」
- 「导出 1080p 竖屏渲染任务，并把工程 JSON 给我。」
- 「在素材库里搜 torn paper 纹理和 swoosh 音效，挑 MotionGo 能用的下载链接给我。」
- 「搜一个 shopping cart 图标，把 SVG 用到结尾 CTA 旁边。」

AI 搭好的工程保存在本地 `motiongo-project.json`（路径可用环境变量
`MOTIONGO_PROJECT_FILE` 指定），在 MotionGo 网页编辑器里导入这个文件即可打开精修。
`examples/示例工程.json` 是一份自测生成的示例工程，可直接导入看效果。

## 工具清单（16 个）

| 工具 | 作用 | 积分 |
| --- | --- | --- |
| create_project | 新建工程（分辨率/帧率/时长/背景） | 免费 |
| import_code_animation | 代码动画一键导入（Remotion/JSX/GSAP/JSON） | 2 |
| create_layer | 建图层（原生 17 种类型，含 path 钢笔路径可传 anchors） | 免费 |
| set_keyframe | 打关键帧（原生 16 属性，含 Trim Paths，带缓动/贝塞尔） | 免费 |
| add_effect | 加特效（粒子/Saber/发光/故障/色差/胶片颗粒等） | 免费 |
| apply_style_preset | 套 15 种 MG 风格预设 | 1 |
| ai_commerce_script | AI 带货脚本：钩子 + 分镜 + 建图层 | 3 |
| split_video | 视频切段 | 1 |
| add_transition | 加转场（溶解/推拉/缩放模糊/闪白/擦除） | 1 |
| add_subtitles | 批量生成字幕图层 | 2 |
| apply_filter | 套调色滤镜 | 1 |
| export_video | 生成导出渲染任务 | 5 |
| get_project | 读取完整工程 JSON | 免费 |
| search_assets | 搜 Motionstyles 免费素材库（900+，标注 MotionGo 是否可用） | 免费 |
| get_asset | 查看某个素材详情与包内文件 | 免费 |
| search_icons | 搜 21000+ 免费 SVG 图标（返回 SVG 代码） | 免费 |

## 素材库：Motionstyles 免费素材（v0.3.0 新增）

插件内置 Motionstyles 免费素材库搜索，无需账号和 API 密钥：
900+ 模板、图形、字体、音乐、音效，外加 21000+ 开源 SVG 图标。

- `search_assets` 按关键词（英文效果更好，如 `noise`、`torn paper`）搜索，
  结果标注 MotionGo 可用性：png/jpg/svg/字体/音频/mp4 可直接用；
  aep/prproj/mogrt/psd 等需 AE/Adobe 软件，标注「需 AE，MotionGo 不可用」并排在后面。
- `get_asset` 看详情与压缩包内文件；`search_icons` 直接返回 SVG 代码。
- **授权注意**：免费项可用于个人和商业项目、不用署名；
  但**不可转售文件本身、不可用于训练 AI 模型**。下载限速 20 次/分钟、60 次/小时，
  只下载当前工程需要的。完整条款见 https://www.motionstyles.com/license

## 配置项（环境变量）

| 变量 | 说明 |
| --- | --- |
| `MOTIONGO_PROJECT_FILE` | 工程 JSON 保存路径，默认当前目录 `motiongo-project.json` |
| `MOTIONGO_API_URL` | 远程账号/积分服务地址（预留，未上线前留空） |
| `MOTIONGO_API_KEY` | 账号 API Key（预留，未上线前留空） |

未配置远程服务时为**本地模式**：全部工具真实可用，工程存本地文件；
扣积分的操作只在结果里注明应扣积分，**不实际扣费**。

## 常见问题

**AI 客户端里看不到 motiongo 工具？**
先在插件文件夹运行 `node test-client.js` 确认服务器正常；
再检查配置文件里的路径是否换成了实际路径、JSON 格式是否合法；
最后完全重启 AI 客户端（不是只关窗口）。

**Windows 路径怎么写？**
用正斜杠最省事，如 `D:/motiongo-agent-plugin/server.js`；
用反斜杠则要在 JSON 里写双反斜杠 `D:\\motiongo-agent-plugin\\server.js`。

**工程文件在哪？怎么在 MotionGo 里打开？**
默认在 AI 客户端当前目录下的 `motiongo-project.json`，
或你用 `MOTIONGO_PROJECT_FILE` 指定的位置。
在 MotionGo 网页编辑器里用「导入工程」打开它，图层和关键帧都在，继续精修。

**导出视频为什么没直接给我 MP4？**
本地模式下插件生成的是渲染任务规格，不做渲染本身。
在 MotionGo 网页编辑器打开工程，用渲染队列（Mediabunny）导出 MP4；
云端渲染是付费权益的设计方向，尚未上线。

**代码导入能还原多少？**
MotionGo JSON 精确导入；Remotion/JSX/GSAP 代码为尽力解析
（提取文本、颜色、时长、帧率并生成错峰入场图层），
spring 物理和逐帧逻辑不会完整还原，导入后在编辑器里精修。

## 限制说明（诚实标注）

- 远程账号、积分、支付**尚未接入**：本地模式为真实现，计费文档是设计稿。
- 导出为渲染任务规格，本地不直接出 MP4（见上）。
- 带货脚本为本地规则生成，未接云端大模型；文案质量靠 AI 客户端润色卖点输入。
- 工程状态为单工程本地文件，暂不支持多工程并行与云端同步。

## 文件结构

```
motiongo-agent-plugin/
├── server.js              # MCP 服务器（零依赖，Node >= 18）
├── test-client.js         # 自测客户端（JSON-RPC 全流程验证）
├── package.json
├── configs/               # Claude Code / Codex / Cursor 三份配置示例
├── docs/积分计费设计.md    # 档位、积分单价、支付通道（设计稿）
├── examples/示例工程.json  # 可导入 MotionGo 的示例工程（原生格式）
├── test-native-project.json # 原生格式测试工程（钢笔路径 + Trim 关键帧）
└── README.md
```

made by muse
