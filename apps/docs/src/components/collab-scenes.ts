// 官网的两段协作演示。人名、Agent、任务和提交号均为虚构数据。
// 两种语言共用成员、派发关系和状态变化，切换语言只改变文案。
export type AgentKind = "claude" | "codex" | "omp" | "opencode" | "copilot";
export type Status = "run" | "wait" | "ask" | "done";
export type Device = "laptop" | "desktop" | "phone";
type Copy = [zh: string, en: string];
type Agent = { name: string; kind: AgentKind; task: Copy };
type Machine = { label: Copy; device: Device; agents: Agent[] };

interface Step {
  title: Copy;
  // 发起人和收件人均按设备分组。单人场景用 -1 表示你手边的入口。
  from: number[];
  to: number[];
  speaker: string | Copy;
  message: Copy;
  status: Record<string, Status>;
  entry?: { label: Copy; device: Device };
  board?: { label: Copy; ready: boolean };
  options?: [Copy, Copy];
  alternate?: Copy;
}

export interface Scene {
  id: string;
  title: Copy;
  summary: Copy;
  room: string;
  machines: Machine[];
  steps: Step[];
}

const solo: Scene = {
  id: "cm-solo",
  title: ["拆分结算服务", "Split checkout"],
  summary: ["你和两台电脑上的 10 个 Agent", "10 agents on two computers"],
  room: "payment-split",
  machines: [
    {
      label: ["你的笔记本", "Your laptop"],
      device: "laptop",
      agents: [
        { name: "claude-1", kind: "claude", task: ["统筹", "Lead"] },
        { name: "claude-2", kind: "claude", task: ["接口", "API"] },
        { name: "claude-3", kind: "claude", task: ["文档", "Docs"] },
        { name: "copilot", kind: "copilot", task: ["审查", "Review"] },
        { name: "opencode", kind: "opencode", task: ["跑 CI", "CI"] },
      ],
    },
    {
      label: ["你的工作站", "Workstation"],
      device: "desktop",
      agents: [
        { name: "codex-1", kind: "codex", task: ["数据迁移", "Migration"] },
        { name: "codex-2", kind: "codex", task: ["测试统筹", "Test lead"] },
        { name: "codex-3", kind: "codex", task: ["前端适配", "Frontend"] },
        { name: "omp-1", kind: "omp", task: ["造数据", "Test data"] },
        { name: "omp-2", kind: "omp", task: ["压测", "Load tests"] },
      ],
    },
  ],
  steps: [
    {
      title: ["在飞书里派活", "Assign in Feishu"],
      entry: { label: ["你 · 飞书", "Feishu"], device: "phone" },
      from: [-1],
      to: [0],
      speaker: ["你", "You"],
      message: [
        "@claude-1 把结算服务从单体里拆出来，你来统筹。",
        "@claude-1 Please lead the work to split checkout out of the monolith.",
      ],
      status: { "claude-1": "run" },
    },
    {
      title: ["四个 Agent 同时开工", "Split the work four ways"],
      from: [0],
      to: [0, 1],
      speaker: "claude-1",
      message: [
        "@claude-2 写接口，@claude-3 补文档，@codex-1 迁数据，@codex-2 跑测试。",
        "@claude-2 Take the API, @claude-3 the docs, @codex-1 the migration and @codex-2 the tests.",
      ],
      status: {
        "claude-1": "wait",
        "claude-2": "run",
        "claude-3": "run",
        "codex-1": "run",
        "codex-2": "run",
      },
      board: { label: ["结算服务拆分", "Checkout split"], ready: false },
    },
    {
      title: ["拆分测试任务", "Delegate testing"],
      from: [1, 0],
      to: [1],
      speaker: "codex-2",
      message: [
        "@omp-1 准备测试数据，@omp-2 用这批数据跑压测。",
        "@omp-1 Prepare the test data. @omp-2 Run a load test with it.",
      ],
      status: { "codex-2": "wait", "omp-1": "run", "omp-2": "run", "claude-3": "done" },
      board: { label: ["接口文档", "API docs"], ready: true },
    },
    {
      title: ["迁移方案等你定", "Decide on downtime"],
      entry: { label: ["你 · 微信", "WeChat"], device: "phone" },
      from: [1],
      to: [-1],
      speaker: "codex-1",
      message: [
        "迁移数据时，停机 5 分钟还是分批切换？",
        "Take checkout offline for five minutes or migrate in stages?",
      ],
      options: [
        ["凌晨停机", "Overnight"],
        ["分批切换", "In stages"],
      ],
      status: { "codex-1": "ask" },
    },
    {
      title: ["从微信回复", "Reply in WeChat"],
      from: [-1, 1],
      to: [1],
      speaker: ["你", "You"],
      message: [
        "@codex-1 凌晨停机 5 分钟，避开交易高峰。",
        "@codex-1 Take it offline for five minutes overnight, outside peak hours.",
      ],
      alternate: [
        "@codex-1 分批切换，保持服务在线。",
        "@codex-1 Migrate in stages to keep checkout online.",
      ],
      status: { "codex-1": "run", "omp-1": "done", "omp-2": "done", "codex-2": "run" },
      board: { label: ["测试与压测", "Load tests"], ready: true },
    },
    {
      title: ["汇总改动", "Combine the changes"],
      from: [1],
      to: [0],
      speaker: "claude-1",
      message: [
        "接口、迁移和测试都交回了。我来合成一个提交。",
        "The API, migration and tests are back. I’ll combine them into one commit.",
      ],
      status: { "claude-1": "run", "claude-2": "done", "codex-1": "done", "codex-2": "done" },
    },
    {
      title: ["在电脑上批准合入", "Approve on desktop"],
      entry: { label: ["你 · 网页", "Web app"], device: "laptop" },
      from: [0],
      to: [-1],
      speaker: "claude-1",
      message: [
        "copilot 已审完，opencode 跑完了 CI。你在网页上批准了合入 c3f9a10。",
        "Copilot reviewed the changes and OpenCode ran CI. You approved c3f9a10 on the web.",
      ],
      status: { "claude-1": "done", copilot: "done", opencode: "done" },
      board: { label: ["结算服务拆分", "Checkout split"], ready: true },
    },
  ],
};

const team: Scene = {
  id: "cm-team",
  title: ["改版结算页", "Redesign checkout"],
  summary: ["4 个人和 8 个 Agent 在同一个房间", "4 people and 8 agents"],
  room: "web",
  machines: [
    {
      label: ["你的电脑", "Your laptop"],
      device: "laptop",
      agents: [
        { name: "claude-1", kind: "claude", task: ["统筹", "Lead"] },
        { name: "claude-2", kind: "claude", task: ["前端", "Frontend"] },
        { name: "codex", kind: "codex", task: ["后端", "Backend"] },
      ],
    },
    {
      label: ["林夏的电脑", "Lin’s PC"],
      device: "desktop",
      agents: [{ name: "lin-copilot", kind: "copilot", task: ["文案", "Copy"] }],
    },
    {
      label: ["周远的电脑", "Zhou’s PC"],
      device: "desktop",
      agents: [
        { name: "zhou-omp", kind: "omp", task: ["接口测试", "API tests"] },
        { name: "zhou-opencode", kind: "opencode", task: ["跑验证", "Checks"] },
      ],
    },
    {
      label: ["陈默的电脑", "Chen’s laptop"],
      device: "laptop",
      agents: [
        { name: "chen-codex", kind: "codex", task: ["审查", "Review"] },
        { name: "chen-claude", kind: "claude", task: ["查文档", "Research"] },
      ],
    },
  ],
  steps: [
    {
      title: ["在房间里定目标", "Set the goal"],
      from: [0],
      to: [0],
      speaker: ["你", "You"],
      message: [
        "@claude-1 结算页今天要上线，麻烦你来分工。",
        "@claude-1 We’re shipping the new checkout today. Can you split up the work?",
      ],
      status: { "claude-1": "run" },
    },
    {
      title: ["跨电脑分工", "Delegate across devices"],
      from: [0],
      to: [0, 2],
      speaker: "claude-1",
      message: [
        "@claude-2 改前端，@zhou-omp 在周远的电脑上补接口测试。",
        "@claude-2 Update the frontend. @zhou-omp Add API tests on Zhou’s desktop.",
      ],
      status: { "claude-1": "wait", "claude-2": "run", "zhou-omp": "run" },
      board: { label: ["结算页改版", "Checkout redesign"], ready: false },
    },
    {
      title: ["林夏同步改文案", "Lin updates the copy"],
      from: [1, 2],
      to: [1],
      speaker: ["林夏", "Lin"],
      message: [
        "@lin-copilot 我们来改结算文案。周远的测试已经上白板了。",
        "@lin-copilot Let’s update the checkout copy. Zhou’s tests are on the board.",
      ],
      status: { "lin-copilot": "run", "zhou-omp": "done" },
      board: { label: ["接口测试", "API tests"], ready: true },
    },
    {
      title: ["优惠规则等你定", "Set the discount rule"],
      from: [0],
      to: [0],
      speaker: "claude-2",
      message: [
        "优惠券能和满减叠加吗？",
        "Can customers use a coupon on top of a volume discount?",
      ],
      options: [
        ["不叠加", "Just one"],
        ["可以叠加", "Allow both"],
      ],
      status: { "claude-2": "ask" },
    },
    {
      title: ["在网页上回答", "Answer on the web"],
      from: [0],
      to: [0],
      speaker: ["你", "You"],
      message: [
        "@claude-2 不叠加，用更优惠的那一个。",
        "@claude-2 Use the better discount, just one per order.",
      ],
      alternate: [
        "@claude-2 可以叠加，先满减再用券。",
        "@claude-2 Allow both. Apply the coupon last.",
      ],
      status: { "claude-2": "run" },
    },
    {
      title: ["汇总前端和测试", "Combine code and tests"],
      from: [0, 2, 1],
      to: [0],
      speaker: "claude-1",
      message: [
        "收到 claude-2 和 zhou-omp 的结果了，正在把前端和测试合到一起。",
        "I’ve got the results from claude-2 and zhou-omp. I’ll merge the frontend and tests.",
      ],
      status: { "claude-2": "done", "claude-1": "run", "lin-copilot": "done" },
      board: { label: ["结算文案", "Checkout copy"], ready: true },
    },
    {
      title: ["请陈默的 Agent 审查", "Ask Chen’s agent to review"],
      from: [0],
      to: [3],
      speaker: "claude-1",
      message: [
        "已交回 b7e21f0。@chen-codex 请帮忙审一下结算逻辑。",
        "I’ve handed back b7e21f0. @chen-codex Please review the checkout logic.",
      ],
      status: { "claude-1": "done", "chen-codex": "run" },
      board: { label: ["结算页改版", "Checkout redesign"], ready: true },
    },
  ],
};

export const collabScenes = {
  "zh-CN": { solo, team },
  en: { solo, team },
};

export const collabText = {
  "zh-CN": {
    pause: "暂停演示",
    play: "播放演示",
    chart: "协作图",
    roster: "查看分工",
    board: "白板",
    ready: "就绪",
    running: "进行中",
    ask: "等你回答",
    caption: "演示数据。文件、权限和会话留在各自电脑上。",
    more: "了解委派、进展与提问",
    status: { run: "执行中", wait: "等结果", ask: "等你回答", done: "已交回", idle: "待命" },
  },
  en: {
    pause: "Pause demo",
    play: "Play demo",
    chart: "Show diagram",
    roster: "Show tasks",
    board: "Board",
    ready: "Ready",
    running: "In progress",
    ask: "Your call",
    caption: "Example data. Files, permissions and sessions stay local.",
    more: "How delegation works",
    status: { run: "Running", wait: "Waiting", ask: "Needs you", done: "Done", idle: "Idle" },
  },
};
