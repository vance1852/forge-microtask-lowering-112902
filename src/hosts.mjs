// 动作注册表与宿主模型。
//
// 动作分两类：
//   local     —— 只影响本工作流内部状态（prepare/cleanup/undo 等），前台不可见；
//   foreground —— 会把内容送向前台（show/emit/undo 这类带撤销语义的动作），
//                 经历 queued -> sent -> observed，sent 不等于 observed。
//
// 宿主描述：
//   yields               该宿主在每个 turn 边界会排空哪些队列（microtask/timer）；
//   combine              是否允许把互不影响的本地准备步骤合并到同一轮；
//   ack                  inline（送出同轮即可 observed）/ deferred（sent 与 observed 分离）；
//   cancelQueuePosition  外部 cancel 进入微任务队列的相对位置：'fifo'（队尾，按相对位置）
//                        或 'head'（下一轮队首，compact 的合并策略会让取消先于脚本微任务被感知）；
//   cleanupBound         on cancel 分支 cleanup 的默认有界完成步数。

const FOREGROUND_PREFIXES = ['show', 'emit', 'undo', 'timer'];
const LOCAL_PREFIXES = ['prepare', 'cleanup'];

export class ActionRegistry {
  constructor(overrides = {}) {
    this.overrides = new Map(Object.entries(overrides));
  }

  classify(name) {
    if (this.overrides.has(name)) return this.overrides.get(name);
    const head = name.split('-')[0];
    if (FOREGROUND_PREFIXES.includes(head)) return 'foreground';
    if (LOCAL_PREFIXES.includes(head)) return 'local';
    // 未声明的动作默认按本地处理，避免把内部动作误送前台。
    return 'local';
  }

  isForeground(name) {
    return this.classify(name) === 'foreground';
  }
}

export const DEFAULT_REGISTRY = new ActionRegistry({
  // 显式登记样例规程中的动作；只登记无法靠前缀可靠判断的特例，
  // show-/emit-/undo-/timer- 前缀统一由 classify 的前缀规则识别为前台。
  'show-draft': 'foreground',
  'emit-retry': 'foreground',
  prepare: 'local',
  'prepare-input': 'local',
  cleanup: 'local',
});

export const DEFAULT_HOSTS = {
  native: {
    yields: ['microtask', 'timer'],
    combine: false,
    ack: 'inline',
    cancelQueuePosition: 'fifo',
    cleanupBound: 2,
  },
  compact: {
    yields: ['microtask'],
    combine: true,
    ack: 'deferred',
    cancelQueuePosition: 'head',
    cleanupBound: 2,
  },
};

// 从 records.json 的 hosts 段补全为内部宿主描述；未给出的策略取保守默认。
export function hostFromRecord(recordHost, fallbackName) {
  const base = DEFAULT_HOSTS[fallbackName] ?? {
    yields: ['microtask'],
    combine: false,
    ack: 'deferred',
    cancelQueuePosition: 'fifo',
    cleanupBound: 2,
  };
  return {
    ...base,
    yields: recordHost.yields ? [...recordHost.yields] : base.yields,
    combine: recordHost.combine ?? base.combine,
  };
}

export function normalizeHost(name, host) {
  const base = DEFAULT_HOSTS[name] ?? {};
  const merged = { ...DEFAULT_HOSTS.native, ...base, ...host };
  if (!['inline', 'deferred'].includes(merged.ack)) {
    const err = new Error(`宿主 ${name} 的 ack 只能是 inline 或 deferred`);
    err.code = 'ORCH_HOST';
    throw err;
  }
  if (!['fifo', 'head'].includes(merged.cancelQueuePosition)) {
    const err = new Error(`宿主 ${name} 的 cancelQueuePosition 只能是 fifo 或 head`);
    err.code = 'ORCH_HOST';
    throw err;
  }
  return { name, ...merged };
}

export function loadHosts(hostMap = DEFAULT_HOSTS) {
  const out = {};
  for (const [name, host] of Object.entries(hostMap)) {
    out[name] = normalizeHost(name, host);
  }
  return out;
}
