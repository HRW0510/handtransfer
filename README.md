# handtransfer（文字→手语能力层）

给聋人用的**文字→手语**能力：一段文字进去，用手语视频播出来。

做成**一个开关**，接进同学们已有的平台——不是再做一个 App：

- 进杰的课程平台：课件、题目、任务说明 → 手语
- 礼靖的项目管理平台：任务、状态、提醒 → 手语
- 自带演示页：没有平台也能看效果

**怎么工作**：宿主把页面文字 POST 给 `/v1/text-to-sign` → 返回片段列表 → 播放器逐段播。
**没有视频的词自动降级**成卡片（字幕/指语），界面明示，不假装看懂。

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
| `whr-algorithm/` | 吴浩然 | @HRW0510 | 口语翻译（ASR）、文字→手语服务端、播放器、采集 | T2S 接口 + 转写；识别/病史码**暂停** |
| `cjj-course/` | 陈进杰 | @wopgg-coo | 课程平台 + 双朝向界面 + 课程内容 | 课程页能调 T2S、8–10 节课 |
| `clj-pm/` | 陈礼靖 | @SAMOYEYA2333 | 排期、会议、风险、预算 | 倒排表、风险台账、周会纪要 |
| `lxx-review/` | 黎晓雪 | @Thasde | PRD、原型、验收标准、审核 | PRD v1、验收清单、答辩问题库 |
| `cxh-application/` | 陈小慧 | @liam2327 | 申报书、说明书、答辩、证据台账 | 11-08 三件套、证据来源表 |

**共享区**（谁都可以读，改动要走 PR）：

| 目录 | 放什么 |
|---|---|
| `contracts/` | 接口契约，**只读**；改一次要两个模块负责人一起 approve |
| `data/scenarios/` | 场景包：`course` / `pm` 为主线；`emergency` / `window` 已归档 |
| `docs/` | 决策记录、架构、操作手册（`docs/策略/` 是历史归档） |
| `scripts/` | 一键脚本、每日备份 |
| `hardware/` | 装置——**当前不做**，见下 |

## ⚠️ 三个必须知道的问题

1. **`hardware/` 暂停**。急诊方向作废后，"三防终端"不再是必需；演示形态改为**笔记本 + 手机面对面**（见 `docs/演示-校赛方案.md` 八·B）。硬件只在拿到患者侧的明确订单时才重启。
2. **吴浩然挂了 5 个活跃目录**（口语翻译 + 服务端 + 播放器 + 采集 + 识别暂停）。这是瓶颈，本周优先只做"服务端 + 词表"。
3. **手语素材还是 0 条**。NationalCSL-DP 要张老师签字才能申请，视频没到之前所有词都走降级卡片。

## 目录结构

```
handtransfer/
├── whr-algorithm/
│   ├── speech/            # 口语翻译：说话 → 文字（ASR，正职）
│   ├── server/            # 文字→手语 服务（T2S，正职）
│   ├── player/            # 手语播放器 + 演示页
│   ├── collect/           # 骨架采集工具（含 258 维）
│   ├── recognition/       # 手语识别（暂停，ADR-006）
│   └── card/              # 病史码（暂停，急诊方向作废）
├── cjj-course/
│   ├── terminal/          # 双朝向界面（聋人侧 / 医护侧）
│   ├── courses/           # 课程内容、题库、考核标准
│   └── platform/          # 训考用平台前后端
├── clj-pm/
│   ├── plan/  meetings/  risks/
├── lxx-review/
│   ├── prd/  prototype/  review/
├── cxh-application/
│   ├── 申报书/  说明书/  答辩/  证据台账/
├── contracts/             # 接口契约（只读）
├── data/scenarios/        # 场景包：course / pm（主线）+ emergency / window（归档）
├── docs/                  # 决策记录、架构、手册
├── hardware/              # 装置（暂停，当前不做）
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

当前主线是 `course`（进杰的课程平台）与 `pm`（礼靖的项目管理平台）；
`emergency` / `window` 是 v3 急诊与窗口版的遗留数据，保留作参照，不再投入。

## 当前进度

> 每周日 22:00 由吴浩然更新一次；状态只写"能跑 / 有骨架 / 没开始"，不写"进行中"。

**2026-10-30 本次更新**

- 方向定为**文字→手语单向**（ADR-006），识别后置
- **T2S 接口契约 v0.1 + mock 服务 + 播放组件**落地，24 个词可跑通
- 词表改为**通用界面词**（删掉此前自拟的软件测试术语）
- 素材来源调研完成：Spread the Sign 禁下载；**NationalCSL-DP（6707 词，CC BY 4.0）需教师签字**
- 商业化策略：**视频做成可替换资源层**（演示用许可素材，商业化换自录）

| 模块 | 谁 | 状态 | 下一步 |
|---|---|---|---|
| `whr-algorithm/speech` | 吴浩然 | **能跑**：faster-whisper 环境 + 转写脚本，`--check` 通过 | 下模型，跑一段课程音频出 CER |
| `whr-algorithm/server` | 吴浩然 | **能跑**：`mock_t2s.py` 文字→手语接口，24 词，实测 2ms | 词表扩到 300；加批量接口 |
| `whr-algorithm/player` | 吴浩然 | **能跑**：`sign-player.js` + 演示页，无视频自动降级 | 接进课程平台试播 |
| `whr-algorithm/collect` | 吴浩然 | **有骨架**：258 维骨架采集工具，未实跑 | 装 mediapipe 跑一次 |
| `whr-algorithm/recognition` | 吴浩然 | **暂停**：识别后置（ADR-006） | 12 月后再启动 |
| `whr-algorithm/card` | 吴浩然 | 没开始 | 静态码 |
| `cjj-course/terminal` | 进杰 | 没开始 | 按 `contracts/api.md` 调 T2S 接口 |
| `cjj-course/courses` | 进杰 | **有词表**：course 12 词 + 1 个示例脚本 | 拿真实课稿扩词 |
| `cjj-course/platform` | 进杰 | 没开始 | 先做课程播放 |
| `clj-pm` | 礼靖 | **有模板**：计划/纪要/风险台账 | 本周开始记 |
| `lxx-review` | 晓雪 | 没开始 | 照 `C-T01` 写第一版 PRD |
| `cxh-application` | 小慧 | 没开始 | 11-08 是硬截止 |
| **手语素材** | 吴浩然 + 张老师 | **待授权**：STN / NationalCSL-DP 两份申请已备好 | 老师签字后发出 |
| `hardware` | 暂空 | 没开始 | 谁有精力谁认领 |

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
