# data/scenarios —— 场景包

**负责人：吴浩然（词表）｜进杰 / 礼靖（场景侧引用）**

一个场景 = 一套**词表** + 一套**任务脚本**。代码不感知场景，只认 `scene` 字符串。

```
data/scenarios/
├── course/                 # 进杰的课程平台
│   ├── vocab.csv           # 12 词
│   └── task-scripts/       # 1 个示例
└── pm/                     # 礼靖的项目管理平台
    ├── vocab.csv           # 12 词
    └── task-scripts/       # 1 个示例
```

## vocab.csv 格式

表头**固定**（改格式必须同时改 `scripts/ci/check_structure.py` 与 `whr-algorithm/server/mock_t2s.py`）：

```csv
term_id,zh,gloss,pinyin,en,scene,category,priority,sign_video,notes,review_status,source,variant_of
C001,你好,HELLO,nihao,hello,course,greeting,1,,,L0,,
C007,不客气,YOURE_WELCOME_2,bukeqi,you are welcome (2nd sign),course,greeting,1,,,L0,,C006
```

| 列 | 必填 | 规则 |
|---|---|---|
| `term_id` | 是 | `C` / `P` + 三位数字 |
| `zh` | 是 | 中文词面，服务端按最长匹配检索 |
| `gloss` | 否 | 概念标签，**大写 ASCII**（`START` `SUBMIT`），不是拼音。**留空 = 收了词但没有可靠打法**，服务端会自动降级成字幕 |
| `pinyin` | 否 | 拼音，给指语/检索兜底 |
| `en` | 否 | 英文，给跨语言检索留的口子 |
| `scene` | 是 | 与目录名一致：`course` / `pm` |
| `category` | 否 | `action` / `object` / `time` / `state` |
| `priority` | 否 | 1 = 必须有动作，2 = 可选 |
| `sign_video` | 否 | 覆盖默认命名；一般留空 |
| `notes` | 否 | 打法依据、易混词提醒 |
| `review_status` | 是 | 审核等级 `L0`/`L1`/`L2`/`L3`，含义见 `contracts/api.md`。**没核过就写 L0，不许跳级** |
| `source` | 否 | 打法出处（词表第几页、哪个视频、哪次审核），L1 起必须填 |
| `variant_of` | 否 | 同一个中文词的第二种打法填主打法的 `term_id`（如 C007 填 `C006`）。**变体只进动作库，不参与文本匹配**——文本命中永远选主打法 |

动作资源的查找顺序（服务端）：`player/samples/<TERM_ID>.json`（骨架，如 `C001.json`）→ `player/samples/<GLOSS>.json` → `media/<scene|common>/<TERM_ID>.mp4`（视频）→ 都没有就降级。**动作 JSON 与 manifest 的 zh/gloss 一律以本词表为准**，`collect/samples/index.csv` 只是录制现场日志，不回写。

## task-scripts/

每个文件 = **一段真实页面文字 → 手语切分**的对照样本，命名 `C-Txx-xxx.md`。

两个用途：给词表定边界、给答辩讲故事。**词表里的词必须能在这找到出处**，找不到就删。

## 现在为什么只有 12 个词

故意的。course 先收**课堂问候与课堂指令词**（你好 / 谢谢 / 上课 / 下课……），这是第一批评审最关心的"见面就能用"的词；pm 收**通用界面词**（任务 / 提交 / 审核……）。等进杰、礼靖给真实页面文字，按出现频率扩表——而不是拍脑袋造专业词（那一版已经删过一次了）。

> 当前状态：course **12 条动作已录制（L0 自录，待审核）**；pm **0 条动作**，全部走降级。别把"词表里有词"说成"有手语"。
