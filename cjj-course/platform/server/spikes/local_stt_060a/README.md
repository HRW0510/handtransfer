# 060A 本地字幕试跑

用 Windows x64 和 CPython 3.9.13 运行。识别使用 sherpa-onnx 1.13.3 和 CPU 双线程。模型为中英流式 Zipformer `sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20`，采用上游示例的 INT8 encoder、FP32 decoder、INT8 joiner。依赖、权重、WAV 和测试日志均放在仓库外。下载完成后识别可离线运行，无需 API Key。脚本默认只在内存处理采样。

## 准备

从仓库根执行。准备完成后，在新 PowerShell 窗口重设 `$work`、`$python`、`$spike` 和 `STT_060A_MODEL_DIR` 即可复用现有环境。

```powershell
$work = Join-Path $env:LOCALAPPDATA 'CjjCourse\stt-060a'
$python = Join-Path $work 'venv\Scripts\python.exe'
$spike = Join-Path $PWD 'platform\server\spikes\local_stt_060a'
New-Item -ItemType Directory -Force -Path $work | Out-Null
python -m venv (Join-Path $work 'venv')
if ($LASTEXITCODE) { throw '创建虚拟环境失败' }
& $python -m pip install -r (Join-Path $spike 'requirements.txt')
if ($LASTEXITCODE) { throw '安装识别依赖失败' }

$name = 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20'
$archive = Join-Path $work "$name.tar.bz2"
curl.exe -fL "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$name.tar.bz2" -o $archive
if ($LASTEXITCODE) { throw '模型下载失败，可将已解压的模型目录拷贝到展示机' }
tar.exe -xf $archive -C $work
if ($LASTEXITCODE) { throw '模型解压失败' }
$env:STT_060A_MODEL_DIR = Join-Path $work $name
```

使用拷贝的模型时，将 `STT_060A_MODEL_DIR` 指向包含 `tokens.txt`、`encoder-epoch-99-avg-1.int8.onnx`、`decoder-epoch-99-avg-1.onnx`、`joiner-epoch-99-avg-1.int8.onnx` 的目录。单次运行可传 `--model-dir` 覆盖环境变量。模型来源见 [sherpa-onnx 中英 Zipformer 文档](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/online-transducer/zipformer-transducer-models.html#csukuangfj-sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20-bilingual-chinese-english)。

## 麦克风和文件验证

```powershell
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
& $python (Join-Path $spike 'local_stt.py') --list-devices
$device = Read-Host '请输入你已授权使用的麦克风输入编号'
& $python (Join-Path $spike 'local_stt.py') --device $device
```

每次先核对设备名称和 Host API。实体麦克风与远控虚拟输入可能同时出现。现场操作者在 Windows 隐私设置中确认允许桌面应用访问麦克风，并明确选择要使用的输入。看到 stderr 的 `mic_ready` 后开讲。按一次 **Ctrl+C** 停止采集，脚本关闭输入流并尝试输出剩余字幕。复测时可附加 `--seconds 140 --levels`，到墙钟时间上限自动释放输入，并在 stderr 记录每 100 ms 的原始 PCM RMS。默认增益为 1，弱信号复测时可用 `--gain` 设置 1 到 20 倍数字增益。

用上游附带的中英混合样例或自己的单声道 16 位 PCM WAV 走同一识别与输出路径。文件按实时速度送入，文件结束会刷新末段。

```powershell
$wav = Join-Path $env:STT_060A_MODEL_DIR 'test_wavs\1.wav'
& $python (Join-Path $spike 'local_stt.py') --wav $wav --levels
```

## 交接给 060B

stdout 为无 BOM 的 UTF-8 JSONL。每个停顿确认段或最后一段独立输出，空段跳过，超长段按最多 1000 个字符切开。每行立即 flush。

```jsonl
{"text":"这节课介绍回归测试"}
```

060B relay 消费 stdout，诊断、设备、过程识别和计时走 stderr。联调入口 `relay_to_classroom.py` 直接用系统管道连接两个子进程，确保已确认字幕在采集进行中送出。PowerShell 管道在本机自动化运行方式中出现过等到输入结束才交付的情况。

在 060B 开发入口启用并开课后，设置实际服务地址、课堂 UUID 和已授权的输入编号。从仓库根运行联调入口。

```powershell
& $python (Join-Path $spike 'relay_to_classroom.py') --base-url $baseUrl --classroom $classroomId -- --device $device
```

可把 `--device $device` 换成 `--wav $wav` 用 WAV 回放验证。彩排可加 `--seconds 140`，等待末段确认并写入后再结束课堂。

`confirmed` 的 `elapsed_s` 是启动音频流后到 stdout flush 的单调时钟时间。`audio_s` 是累计送入的采样时长。用 `level` 日志定位该句话末尾的电平块，将该块的 `elapsed_s` 与确认时间相减。电平块宽 100 ms，时间戳取脚本收到该块的时刻。识别停顿、强制切分、停止和 EOF 分开统计。远控输入只能直接量到 Windows 虚拟输入端之后的延迟。

## 现场朗读稿

正常语速依次朗读，每段停约两秒，整轮约两分钟。逐字母念 API、HTTP、JSON 中的常用缩写时按现场习惯读，保留自然的句中停顿。

1. 今天我们用一个课堂字幕的例子讲回归测试。先打开教师页面，再用学生页面观察结果。
2. 首先调用课堂 API，确认 HTTP 请求已经成功。学生端应该在原来的页面看到第一段字幕。
3. 请求正文用 JSON 表示。每一行只有一个 text 字段，代表一条已经确认的字幕。
4. 接下来使用 Docker 启动演示环境。等服务准备好之后，再开始上课。
5. 课程内容和字幕会保存到 PostgreSQL。刷新页面以后，刚才那几段字幕还应该能看见。
6. 现在请老师翻到下一页。我们继续讲话，同时检查上一页的字幕有没有留在正确的位置。
7. 如果一次请求超时，可以用同一个 UUID 再试一次。重复发送时，学生页面只需要出现一条。
8. 再看一下 Git 里的改动。先检查状态，再对照今天的验收清单，确认每项操作都留下了证据。
9. 我们也会检查 Web 页面在窄屏上的表现。字幕一长，应该自然换行，学生才能跟上内容。
10. 最后我们比较 CPU 推理耗时和实际字幕延迟。请记下明显的错字、遗漏和误听的英文缩写。
11. 以上就是本节课的演示。现在结束课堂，再确认学生页面能看见最后一段回归测试字幕。
