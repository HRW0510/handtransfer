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
term_id,zh,gloss,pinyin,en,scene,category,priority,sign_video,notes,review_status,source
C001,开始,START,kaishi,start,course,action,1,,通用界面词,L0,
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

动作资源的查找顺序（服务端）：`player/samples/<GLOSS>.json`（骨架）→ `media/<scene|common>/<GLOSS>.mp4`（视频）→ 都没有就降级。

## task-scripts/

每个文件 = **一段真实页面文字 → 手语切分**的对照样本，命名 `C-Txx-xxx.md`。

两个用途：给词表定边界、给答辩讲故事。**词表里的词必须能在这找到出处**，找不到就删。

## 现在为什么只有 12 个词

故意的。先收**通用界面词**，等进杰、礼靖给真实页面文字，按出现频率扩表——而不是拍脑袋造专业词（那一版已经删过一次了）。
