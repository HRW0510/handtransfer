(() => {
  "use strict";

  const KEY = "handtransfer.live-classroom.v1";
  const channel = "BroadcastChannel" in window ? new BroadcastChannel("handtransfer-live-classroom") : null;
  const baseQuizzes = [
    {
      id: "quiz-repro",
      title: "课堂小测：写出可复现的缺陷记录",
      subtitle: "结合刚才讲解的复现步骤，完成一次跟练。",
      content: "某同学在点击“提交”后没有看到成功提示。请按照左侧步骤，整理一条别人能够照着复现的缺陷记录。",
      code: "标题：提交后缺少成功提示\n环境：示例项目 / Chrome\n操作：打开缺陷表单 → 填写必填项 → 点击提交\n实际结果：页面没有任何反馈\n预期结果：显示明确的提交结果",
      steps: ["打开示例项目中的“缺陷记录”表单", "按顺序写出复现操作，每一步只做一件事", "分别核对实际结果与预期结果", "检查别人能否仅根据记录重复操作"]
    },
    {
      id: "quiz-boundary",
      title: "课堂小测：找出输入边界",
      subtitle: "观察输入条件，找出最值得优先检查的位置。",
      content: "年龄输入框只允许 18–60 岁。请根据左侧步骤，列出边界值并说明每个值用于检查什么。",
      code: "允许范围：18 ≤ age ≤ 60\n候选值：17 / 18 / 19 / 59 / 60 / 61\n提示：不要只检查输入框正中间的值",
      steps: ["读出题目的最小值和最大值", "列出边界内、边界上和边界外的值", "为每个值写一句检查目的", "核对是否遗漏最小值和最大值"]
    }
  ];
  const defaults = {
    courseTitle: "软件测试基础",
    lessonTitle: "用例与复现步骤",
    teacher: "陈老师",
    plannedMinutes: 45,
    status: "live",
    startedAt: Date.now() - 393000,
    elapsedWhenEnded: 0,
    currentPage: 12,
    activeQuiz: null,
    quizRevision: 0,
    quizOverrides: {}
  };

  function read() {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || "null");
      return { ...defaults, ...(saved || {}), quizOverrides: saved?.quizOverrides || {} };
    } catch (_) {
      return { ...defaults, quizOverrides: {} };
    }
  }

  function write(patch) {
    const next = { ...read(), ...patch, updatedAt: Date.now() };
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch (_) {}
    channel?.postMessage({ type: "state", state: next });
    window.dispatchEvent(new CustomEvent("classroom-state", { detail: next }));
    return next;
  }

  function subscribe(callback) {
    const onMessage = event => callback(event.data.state || read());
    const onStorage = event => { if (event.key === KEY) callback(read()); };
    const onLocal = event => callback(event.detail);
    channel?.addEventListener("message", onMessage);
    window.addEventListener("storage", onStorage);
    window.addEventListener("classroom-state", onLocal);
    callback(read());
    return () => {
      channel?.removeEventListener("message", onMessage);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("classroom-state", onLocal);
    };
  }

  function listQuizzes() {
    const state = read();
    return baseQuizzes.map(quiz => ({ ...quiz, ...(state.quizOverrides[quiz.id] || {}) }));
  }

  function getQuiz(id) {
    return listQuizzes().find(quiz => quiz.id === id) || listQuizzes()[0];
  }

  function saveQuiz(quiz) {
    const state = read();
    return write({ quizOverrides: { ...state.quizOverrides, [quiz.id]: quiz } });
  }

  function elapsedSeconds(state = read()) {
    if (state.status === "live") return Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000));
    return Math.max(0, state.elapsedWhenEnded || 0);
  }

  function formatTime(seconds) {
    const value = Math.max(0, Math.floor(seconds));
    const minutes = Math.floor(value / 60);
    return `${String(minutes).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
  }

  function startClass() {
    return write({ status: "live", startedAt: Date.now(), elapsedWhenEnded: 0, activeQuiz: null });
  }

  function endClass() {
    const state = read();
    return write({ status: "ended", elapsedWhenEnded: elapsedSeconds(state), activeQuiz: null });
  }

  function publishQuiz(id) {
    const state = read();
    return write({ activeQuiz: id, quizRevision: state.quizRevision + 1 });
  }

  function closeQuiz() {
    const state = read();
    return write({ activeQuiz: null, quizRevision: state.quizRevision + 1 });
  }

  function resetDemo() {
    channel?.postMessage({ type: "reset" });
    try { localStorage.removeItem(KEY); } catch (_) {}
    return write({ ...defaults, startedAt: Date.now() - 393000, quizOverrides: {} });
  }

  window.ClassroomDemo = {
    read, write, subscribe, listQuizzes, getQuiz, saveQuiz,
    elapsedSeconds, formatTime, startClass, endClass, publishQuiz, closeQuiz, resetDemo
  };
})();
