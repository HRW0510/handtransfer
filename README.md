# handtransfer（文字→手语能力层）

给聋人用的**文字→手语**能力：一段文字进去，用手语视频播出来。

做成**一个开关**，接进同学们已有的平台——不是再做一个 App：

- 进杰的课程平台：课件、题目、任务说明 → 手语
- 礼靖的项目管理平台：任务、状态、提醒 → 手语
- 自带演示页：没有平台也能看效果

**怎么工作**：宿主把页面文字 POST 给 `/v1/text-to-sign` → 返回片段列表 → 播放器逐段播。
**没有动作的词自动降级**成文字卡片并写明原因（词表没有 / 还没录 / 没有可靠打法），界面明示，不假装看懂。

> **口径变更（ADR-008，2026-10-30）**：v3 的"急诊通 / 职通车、急救病史码、骨架双向识别"**全部作废**。
> `docs/策略/` 只作历史归档，不再作为依据；当前口径以本文件与 [`docs/决策记录.md`](docs/决策记录.md) 为准。
> **规则先读 [`docs/团队规则.md`](docs/团队规则.md)**——只改自己的文件夹，改别人的要先说。
> **CI**：[Actions](https://github.com/HRW0510/handtransfer/actions) 每次 push / PR 跑三项检查（仓库结构、Python 语法、PowerShell 语法与 BOM）。私有仓库不显示徽章，点进去看。

## 名称约定（对外统一，别再出现第四种）

| 用途 | 用哪个 | 说明 |
|---|---|---|
| 对外名称 | **handtransfer** | 材料、路演、答辩、仓库、URL 全用它，**不再有中文名** |
| 能力名 | **文字→手语（T2S）** | 只说这个能力，不叫"手语翻译系统" |
| 读音/写法 | 全小写、连写 | 不写 HandTransfer / 手到声来 |

- 申报、路演、答辩**只说"handtransfer" + "文字→手语"**；"急诊通""职通车"已作废，别再提
- 历史上的 `shoudao-shenglai` 已全部替换成 `HRW0510`（组织方案作废，见 ADR-001）
- 2026-10-30 决定：**弃用中文品牌名**（原名"听办"），全部统一为 `handtransfer`

---

## 五个人，一人一个文件夹

**规矩：只改自己文件夹里的东西。** 要改别人的，先开 issue 说一声。

| 文件夹 | 人 | GitHub | 负责什么 | 关键产出 |
|---|---|---|---|---|
| `whr-algorithm/` | 吴浩然 | @HRW0510 | 口语翻译（ASR）、文字→手语服务端、播放器、采集 | T2S 接口 + 转写 |
| `cjj-course/` | 陈进杰 | @wopgg-coo | 课程平台 + 双朝向界面 + 课程内容 | 课程页能调 T2S、8–10 节课 |
| `clj-pm/` | 陈礼靖 | @SAMOYEYA2333 | 排期、会议、风险、预算 | 倒排表、风险台账、周会纪要 |
| `lxx-review/` | 黎晓雪 | @Thasde | PRD、原型、验收标准、审核 | PRD v1、验收清单、答辩问题库 |
| `cxh-application/` | 陈小慧 | @liam2327 | 申报书、说明书、答辩、证据台账 | 11-08 三件套、证据来源表 |

**共享区**（谁都可以读，改动要走 PR）：

| 目录 | 放什么 |
|---|---|
| `contracts/` | 接口契约，**只读**；改一次要两个模块负责人一起 approve |
| `data/scenarios/` | 场景包：`course` / `pm` |
| `docs/` | 决策记录、架构、操作手册（`docs/策略/` 是历史归档） |
| `scripts/` | 一键脚本、每日备份 |

## ⚠️ 两个必须知道的问题

1. **吴浩然挂了 4 个活跃目录**（口语翻译 + 服务端 + 播放器 + 采集）。这是瓶颈，本周优先只做"服务端 + 词表"。
2. **素材状态（2026-11-01）**：course 12 条动作已自录、全部能播（`L0` 占位，**0 条经审核**）；pm 0 条动作，全走降级。NationalCSL-DP 授权待张老师签字。

## 目录结构

```
handtransfer/
├── whr-algorithm/
│   ├── speech/            # 口语翻译：说话 → 文字（ASR，正职）
│   ├── server/            # 文字→手语 服务（T2S，正职）
│   ├── player/            # 手语播放器 + 演示页
│   └── collect/           # 骨架采集工具（含 258 维）
├── cjj-course/
│   ├── terminal/          # 双朝向界面（聋人侧 / 医护侧）
│   ├── courses/           # 课程内容、题库、考核标准
│   └── platform/          # 训考用平台前后端
├── clj-pm/
│   ├── plan/  meetings/  risks/
├── lxx-review/
│   ├── prd/  prototype/  review/
├── cxh-application/
│   ├── proposal/  manual/  defense/  evidence-log/
├── contracts/             # 接口契约（只读）
├── data/scenarios/        # 场景包：course / pm
├── docs/                  # 决策记录、架构、手册
└── scripts/
```

## 场景包：换场景不改代码

课程和项目管理的差别**只在数据**：

```
data/scenarios/<场景>/
├── vocab.csv          # 词表：term_id / zh / gloss / pinyin / priority
└── task-scripts/      # 任务脚本：一段真实页面文字怎么变成手语
```

- `server` 只认 `scene` + `vocab.csv`，返回片段列表（`segments`）
- `player` 只认 `segments`：有视频播视频，没视频自动降级成卡片
- 加一个新场景 = 加一个目录 + 一份 csv，**代码一行不改**

当前主线是 `course`（进杰的课程平台）与 `pm`（礼靖的项目管理平台）。

## 当前进度

> 每周日 22:00 由吴浩然更新一次；状态只写"能跑 / 有骨架 / 没开始"，不写"进行中"。

**2026-11-01 深夜 本次更新**

- **演示不用再起服务了**：新增单文件离线版 `whr-algorithm/player/手语演示.html`（2 MB，数据+播放器全内嵌，双击即播、断网可用），打包脚本 `build_standalone.py`；删掉 `启动演示.bat`，文档 6 处同步改口径
- **句子级播放**：演示页加「句子」输入框，输入「你好上课」按词切分（最长匹配）逐个播，当前词高亮；词间停顿 260→**120 ms**
- 可视化结论写进文档：2D 半身关键点的天花板就是骨架，人物化试了三版全回退；要更好看只有「真人视频」或「3D」两条路
- 播放器默认风格回到「骨架」，三种风格（骨架 / 人物 / 光点）仍可在页面切换

**2026-10-30 晚**

- 人员目录全部改 ASCII：`whr-algorithm` / `cjj-course` / `clj-pm` / `lxx-review` / `cxh-application`（ADR-009），并加 CI 规则防止再出现中文目录名
- **清理仓库**（10-30）：删掉 `hardware/`、`recognition/`、`card/`、`emergency/`、`window/` 五个作废或暂停的部分（ADR-010），受控文件 126 → 105
- **环境统一**：只留仓库根一个 `.venv`（speech + collect 共用，numpy 1.26 同时满足 mediapipe 与 faster-whisper），`setup_env.ps1` 同步
- `whr-algorithm/collect/使用说明.md`：录制、退出、回看、导出的完整操作说明
- 播放器演示页支持**直接选本地 JSON**，双击 html 也能看自己录的动作

**2026-11-01 晚 已完成**

- **course 12 词全部录制并导出**（每词 3–4 条 raw 原始坐标，含 QC 体检），演示页 12 个动作全部能播，实测 `status=full`
- 词表按真实录制顺序改为**课堂问候 / 课堂指令词**（你好、谢谢、上课、下课……），并加 `variant_of` 列区分主打法与第二打法
- 采集管线升级：存 raw 坐标，导出时补缺口 + 整段归一化 + One-Euro 平滑（抖动降 67–76%）
- 播放器修正：定框只看躯干（垂下的手不再压扁画面）、身体锚定去漂移
- **manifest / 动作 JSON 的 zh+gloss 改为以词表为权威来源**，录制日志不再污染导出产物

**2026-11-01 已完成**

- 契约升 **v0.2**：加 `status`（full/partial/empty）、`coverage`、`counts`、`review_summary`
- 每段可解释：`asset` / `asset_type`（骨架优先、视频其次）、`degraded`、`reason`、`review_status`
- 词表加两列 `review_status`（L0–L3）、`source`，CI 强制校验等级合法
- **模拟宿主页** `whr-algorithm/host-demo/`：一个假课程页 + 手语开关，进杰接之前先演练
- `mock_t2s.py` 一个进程同时提供接口 + 静态页（同源，无跨域），含 `/v1/health` 的 `assets` 真计数

**2026-10-30 白天 已完成**

- 方向定为**文字→手语单向**（ADR-006），识别后置
- **T2S 接口契约 v0.1 + mock 服务 + 播放组件**落地，24 个词可跑通
- 词表改为**通用界面词**（删掉此前自拟的软件测试术语）
- 素材来源调研完成：Spread the Sign 禁下载；**NationalCSL-DP（6707 词，CC BY 4.0）需教师签字**
- 商业化策略：**视频做成可替换资源层**（演示用许可素材，商业化换自录）

| 模块 | 谁 | 状态 | 下一步 |
|---|---|---|---|
| `whr-algorithm/speech` | 吴浩然 | **能跑**：faster-whisper 环境 + 转写脚本，`--check` 通过 | 下模型，跑一段课程音频出 CER |
| `whr-algorithm/server` | 吴浩然 | **能跑**：契约 v0.2，course 12 条动作实测 `status=full`，2ms，降级带原因 | 接进杰真实页面；pm 补录 |
| **演示形态** | 吴浩然 | **能跑**：双击一个 html 就放，不需要 Python / 服务 / 网络 | 录三张截图进材料 |
| `whr-algorithm/player` | 吴浩然 | **能跑**：骨架/视频双播放器 + **单文件离线演示页**（12 动作 + 句子级播放） | 接进课程平台试播 |
| `whr-algorithm/host-demo` | 吴浩然 | **能跑**：模拟课程页 + 手语开关 + 降级提示 | 换成进杰的真实页面 |
| `whr-algorithm/collect` | 吴浩然 | **能跑**：course 12 词录完（每词 3–4 条 + QC），raw 存储 + 平滑导出 | pm 场景补录 |
| `cjj-course/terminal` | 进杰 | 没开始 | 按 `contracts/api.md` 调 T2S 接口 |
| `cjj-course/courses` | 进杰 | **有词表**：course 12 词 + 1 个示例脚本 | 拿真实课稿扩词 |
| `cjj-course/platform` | 进杰 | 没开始 | 先做课程播放 |
| `clj-pm` | 礼靖 | **有模板**：计划/纪要/风险台账 | 本周开始记 |
| `lxx-review` | 晓雪 | 没开始 | 照 `C-T01` 写第一版 PRD |
| `cxh-application` | 小慧 | 没开始 | 11-08 是硬截止 |
| **手语素材** | 吴浩然 + 张老师 | **course：12 条 L0 自录可播（0 条审核）；pm：0 条**；NationalCSL-DP 待签字 | 核对《国家通用手语常用词表》推进 L1；老师签字后申请数据集 |

## 快速开始

```bash
git clone https://github.com/HRW0510/handtransfer.git
cd handtransfer
```

- Python 3.11 / 3.12（**别用 3.14 跑 torch**）
- Node.js 20 / 22 + pnpm
- Git 2.40+

## 协作入口

- 开工前必读：[CONTRIBUTING.md](CONTRIBUTING.md)（第 0 节讲 main 的保护现状）
- 模块边界：[docs/架构与接口边界.md](docs/架构与接口边界.md)
- 逐步操作：[docs/上手操作手册.md](docs/上手操作手册.md)
- 战略与情报：[docs/策略/README.md](docs/策略/README.md)
