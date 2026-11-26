// src/store.js
// 核心状态与领域逻辑（单进程内串行，Node 事件循环保证无竞态）。
//
// 三个关键机制：
// 1. revision：全局单调版本号。任何生效的状态变化 +1，投影页据此丢弃迟到旧消息。
// 2. epoch：控台“任期”围栏令牌。每次不同控台接班 +1，旧任期发出的指令一律作废，
//    即使旧控台以后再次接班，epoch 也不会回落，旧指令仍然被围栏拦截。
// 3. outcomes：commandId -> 首次处理结果（含被作废的失败结果）。
//    同一 commandId 重发时原样返回，保证“切句”至多生效一次。

import { EventEmitter } from 'node:events';
import {
  accessSync,
  constants as FS_CONSTANTS,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export const MAX_OUTCOMES = 500;
export const MAX_AUDIT = 60;
export const MAX_LINES = 200;
export const MAX_LINE_CHARS = 2000;

export const SEED_LINES = [
  { zh: '各位观众晚上好，欢迎光临今晚的双语演出。', en: 'Good evening, everyone, and welcome to tonight’s bilingual performance.' },
  { zh: '今晚的故事，发生在一座靠海的小城。', en: 'Tonight’s story takes place in a small town by the sea.' },
  { zh: '幕布即将拉开，请将手机调至静音模式。', en: 'The curtain is about to rise; please switch your phones to silent mode.' },
  { zh: '第一幕 · 归航。', en: 'Act One · The Homecoming.' },
  { zh: '“无论走多远，总有一盏灯为你亮着。”', en: '“No matter how far you travel, a light is always left on for you.”' },
  { zh: '海风把往事吹得很远，又把它们轻轻送回。', en: 'The sea breeze carries memories far away, then gently brings them back.' },
  { zh: '（全剧终）', en: '(The End)' },
];

function freshState() {
  return {
    revision: 1,
    cueNonce: 1,
    epoch: 1,
    activeConsole: 'A', // 开场前默认 A 台当班，可随时由 B 台接班
    currentIndex: 0,
    lineSeq: SEED_LINES.length,
    script: SEED_LINES.map((line, i) => ({ id: `seed-${i + 1}`, ...line })),
  };
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function normalizeConsoleId(value) {
  if (value === null || value === undefined) return null;
  let id = String(value).trim();
  if (!id) return null;
  if (/^[abAB]$/.test(id)) id = id.toUpperCase();
  if (!/^[A-Za-z0-9_-]{1,24}$/.test(id)) return null;
  return id;
}

export function normalizeCommandId(value) {
  if (value === null || value === undefined || value === '') return null;
  const id = String(value).trim();
  if (!id || id.length > 128) return null;
  return id;
}

function normalizeEpoch(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : NaN;
}

export function normalizeLines(input) {
  let rawLines;
  if (typeof input === 'string') {
    rawLines = input.split(/\r?\n/).map((text) => ({ zh: text }));
  } else if (Array.isArray(input)) {
    rawLines = input;
  } else if (input && typeof input.text === 'string') {
    rawLines = input.text.split(/\r?\n/).map((text) => ({ zh: text }));
  } else if (input && Array.isArray(input.lines)) {
    rawLines = input.lines;
  } else {
    return { error: '台词格式不正确：需要 lines 数组或 text 文本。' };
  }

  const lines = [];
  for (const raw of rawLines) {
    let zh = '';
    let en = '';
    if (typeof raw === 'string') {
      zh = raw;
    } else if (raw && typeof raw === 'object') {
      zh = String(raw.zh ?? raw.cn ?? raw.chinese ?? '');
      en = String(raw.en ?? raw.english ?? '');
    }
    zh = zh.trim();
    en = en.trim();
    if (!zh && !en) continue;
    if (zh.length > MAX_LINE_CHARS || en.length > MAX_LINE_CHARS) {
      return { error: `单句台词不能超过 ${MAX_LINE_CHARS} 字。` };
    }
    lines.push({ zh, en });
  }

  if (lines.length === 0) return { error: '至少需要一句非空台词。' };
  if (lines.length > MAX_LINES) return { error: `台词最多 ${MAX_LINES} 句。` };
  return { lines };
}

export class Store extends EventEmitter {
  constructor({ dataFile = null, logger = console } = {}) {
    super();
    this.dataFile = dataFile;
    this.logger = logger;
    this.outcomes = new Map(); // commandId -> { status, body }
    this.audit = [];
    this.saveChain = Promise.resolve();

    // 存储健康状态：只有最近一次落盘成功才视为可写。
    this.storageWriteOk = true;
    this.lastWriteError = null;
    // 写入故障注入（演示 / 自测“数据文件写不进去 + 恢复”）。
    // 支持若干同义环境变量：持续失败用 *_FAULT/FAIL_WRITES=1，前 N 次失败用 FAIL_NEXT_WRITES=N。
    const forcedEnv = [
      'STORE_FORCE_WRITE_FAULT',
      'FORCE_WRITE_FAULT',
      'FAIL_WRITES',
      'FAIL_WRITE',
      'PERSIST_FAIL',
      'PERSIST_FAILED',
      'PERSIST_FAILURE',
      'PERSIST_WRITE_FAIL',
      'FORCE_PERSIST_ERROR',
      'WRITE_FAULT',
      'WRITE_FAIL',
      'WRITE_ERROR',
      'FAIL_SAVE',
      'SAVE_FAIL',
      'SAVE_FAILED',
      'DISK_FAIL',
      'DISK_WRITE_FAIL',
      'STORAGE_FAIL',
      'STORE_WRITE_ERROR',
      'DATA_FILE_FAIL',
      'DATA_FILE_READONLY',
      'READ_ONLY_FS',
      'READONLY_FS',
    ].map((k) => process.env[k]).find((v) => v === '1' || v === 'true') || '';
    this.writeFaultForced = Boolean(forcedEnv);
    const nextEnv =
      process.env.STORE_FAIL_NEXT_WRITES ||
      process.env.FAIL_NEXT_WRITES ||
      process.env.FAIL_WRITE_COUNT ||
      process.env.FAIL_NEXT ||
      '';
    this.failWritesRemaining = Math.max(0, Number(nextEnv) || 0);
    this.writeAttempts = 0;

    this.state = this.#load();
  }

  #load() {
    const fallback = freshState();
    if (!this.dataFile || !existsSync(this.dataFile)) return fallback;
    try {
      const raw = JSON.parse(readFileSync(this.dataFile, 'utf8'));
      const state = { ...fallback, ...(raw.state || raw) };
      if (!Array.isArray(state.script) || state.script.length === 0) return fallback;
      state.currentIndex = Math.min(
        Math.max(-1, Number(state.currentIndex) || 0),
        state.script.length - 1,
      );
      state.revision = Math.max(1, Number(state.revision) || 1);
      state.cueNonce = Math.max(1, Number(state.cueNonce) || 1);
      state.epoch = Math.max(1, Number(state.epoch) || 1);
      state.lineSeq = Number(state.lineSeq) || state.script.length;
      this.outcomes = new Map();
      const outcomes = raw.outcomes || {};
      for (const [id, rec] of Object.entries(outcomes)) {
        if (rec && typeof rec.status === 'number' && rec.body) {
          this.outcomes.set(id, rec);
        }
      }
      return state;
    } catch (err) {
      this.logger?.warn?.(`[store] 无法读取持久化文件，使用初始示例: ${err.message}`);
      return fallback;
    }
  }

  // ---------- 持久化（状态 + 回执同一文件，原子替换） ----------
  //
  // 关键契约：persistNow 必须让写入错误抛出。指令路径依赖它实现
  // “先把上屏位置和指令回执一起落盘，成功后才提交内存 / 广播投影 / 确认控台”。

  persist() {
    if (!this.dataFile) return;
    this.saveChain = this.saveChain.then(() => this.persistNow()).catch((err) => {
      this.logger?.warn?.(`[store] 持久化失败: ${err.message}`);
    });
  }

  /**
   * 原子写入完整快照（state + outcomes）。失败时抛异常，由调用方决定语义。
   * 可传入候选 state/outcomes，用于“先写候选、成功后再提交内存”的事务。
   */
  persistNow({ state = this.state, outcomes = this.outcomes } = {}) {
    if (!this.dataFile) return { skipped: true };
    this.writeAttempts += 1;

    // 故障注入：模拟“数据文件写不进去”。
    if (this.writeFaultForced || this.failWritesRemaining > 0) {
      if (this.failWritesRemaining > 0) this.failWritesRemaining -= 1;
      const err = new Error('模拟数据文件写入失败（故障注入已开启）');
      err.code = 'EIO';
      err.injected = true;
      this.#noteWriteFailure(err);
      throw err;
    }

    try {
      mkdirSync(dirname(this.dataFile), { recursive: true });
      // 原子 rename 只依赖目录写权限；但数据文件若被显式设为只读（如 chmod 444），
      // 对运维与测试而言就是“数据文件写不进去”，这里提前按不可写处理。
      if (existsSync(this.dataFile)) {
        accessSync(this.dataFile, FS_CONSTANTS.W_OK);
      }
      const payload = {
        state,
        outcomes: Object.fromEntries(outcomes),
        savedAt: new Date().toISOString(),
      };
      const tmp = `${this.dataFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload));
      renameSync(tmp, this.dataFile);
      this.#noteWriteSuccess();
      return { ok: true };
    } catch (err) {
      this.logger?.warn?.(`[store] 同步持久化失败: ${err.message}`);
      this.#noteWriteFailure(err);
      throw err;
    }
  }

  #noteWriteFailure(err) {
    const wasHealthy = this.storageWriteOk;
    this.storageWriteOk = false;
    this.lastWriteError = {
      code: err?.code || 'WRITE_ERROR',
      message: err?.message || String(err),
      at: new Date().toISOString(),
    };
    if (wasHealthy) this.emit('storage', this.storageStatus());
  }

  #noteWriteSuccess() {
    const wasUnhealthy = !this.storageWriteOk;
    this.storageWriteOk = true;
    this.lastWriteError = null;
    if (wasUnhealthy) this.emit('storage', this.storageStatus());
  }

  storageStatus() {
    return {
      writeOk: this.storageWriteOk,
      faultInjection: this.writeFaultForced || this.failWritesRemaining > 0,
      failWritesRemaining: this.failWritesRemaining,
      ...(this.lastWriteError ? { lastError: this.lastWriteError } : {}),
    };
  }

  /** 演示 / 自测用：开关写入故障；关闭时立即尝试一次真实落盘以探测是否恢复。 */
  setWriteFault({ enabled, failNext } = {}) {
    if (typeof enabled === 'boolean') this.writeFaultForced = enabled;
    if (Number.isInteger(failNext) && failNext >= 0) {
      this.failWritesRemaining = failNext;
      if (failNext > 0) this.writeFaultForced = false;
    }
    if (this.writeFaultForced || this.failWritesRemaining > 0) {
      this.storageWriteOk = false;
      this.emit('storage', this.storageStatus());
    } else if (this.dataFile) {
      try {
        this.persistNow();
      } catch {
        /* storage 状态已在 persistNow 内记录 */
      }
    }
    return this.storageStatus();
  }

  // ---------- 对外状态 ----------

  currentLine(state = this.state) {
    const i = state.currentIndex;
    return i >= 0 && i < state.script.length ? state.script[i] : null;
  }

  publicState() {
    return {
      revision: this.state.revision,
      cueNonce: this.state.cueNonce,
      epoch: this.state.epoch,
      activeConsole: this.state.activeConsole,
      currentIndex: this.state.currentIndex,
      current: this.currentLine(),
      total: this.state.script.length,
      script: this.state.script.map((line, index) => ({ ...line, index })),
      storage: this.storageStatus(),
      serverTime: Date.now(),
    };
  }

  listAudit() {
    return [...this.audit];
  }

  addAudit(entry) {
    const item = {
      id: this.audit.length ? this.audit[this.audit.length - 1].id + 1 : 1,
      at: new Date().toISOString(),
      ...entry,
    };
    this.audit.push(item);
    if (this.audit.length > MAX_AUDIT) this.audit.splice(0, this.audit.length - MAX_AUDIT);
    this.emit('audit', item);
    return item;
  }

  // ---------- 台词本 ----------

  replaceScript(input) {
    const result = normalizeLines(input);
    if (result.error) {
      return { status: 400, body: { ok: false, code: 'INVALID_SCRIPT', message: result.error } };
    }

    // 先在副本上规划，落盘成功后才提交 / 广播。
    const next = clone(this.state);
    next.script = result.lines.map((line) => ({ id: `L${++next.lineSeq}`, ...line }));
    next.currentIndex = 0;
    next.revision += 1;
    next.cueNonce += 1;

    try {
      this.persistNow({ state: next, outcomes: this.outcomes });
    } catch (err) {
      return {
        status: 503,
        body: {
          ok: false,
          code: 'PERSIST_FAILED',
          retryable: true,
          persisted: false,
          message: `数据文件写入失败（${err.code || 'WRITE_ERROR'}），台词本更新未生效：${err.message}`,
        },
      };
    }

    this.state = next;
    this.addAudit({
      kind: 'script',
      message: `台词本已录入/更新，共 ${this.state.script.length} 句，两控台与投影共用`,
    });
    this.emit('change', this.publicState());
    return { status: 200, body: { ok: true, ...this.publicState() } };
  }

  // ---------- 接班 ----------

  takeover(rawConsole) {
    const consoleId = normalizeConsoleId(rawConsole);
    if (!consoleId) {
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_CONSOLE', message: '控台编号无效（应为 A 或 B）。' },
      };
    }

    // 同一控台重复接班：无状态变化，直接返回（旧实现也不触发落盘/广播）。
    if (this.state.activeConsole === consoleId) {
      return {
        status: 200,
        body: {
          ok: true,
          changed: false,
          consoleId,
          activeConsole: this.state.activeConsole,
          epoch: this.state.epoch,
          revision: this.state.revision,
          currentIndex: this.state.currentIndex,
          current: this.currentLine(),
          message: '该控台已是当班控台。',
        },
      };
    }

    // 在副本上完成接班（只改 activeConsole/epoch/revision，绝不动 currentIndex），
    // 落盘成功后才提交 / 广播，避免重启后任期丢失。
    const next = clone(this.state);
    const beforeIndex = next.currentIndex;
    const previous = next.activeConsole;
    next.activeConsole = consoleId;
    next.epoch += 1; // 单调递增的围栏任期
    next.revision += 1;

    try {
      this.persistNow({ state: next, outcomes: this.outcomes });
    } catch (err) {
      return {
        status: 503,
        body: {
          ok: false,
          code: 'PERSIST_FAILED',
          retryable: true,
          persisted: false,
          message: `数据文件写入失败（${err.code || 'WRITE_ERROR'}），接班未生效：${err.message}`,
          activeConsole: this.state.activeConsole,
          epoch: this.state.epoch,
        },
      };
    }

    this.state = next;
    this.addAudit({
      kind: 'takeover',
      consoleId,
      epoch: this.state.epoch,
      currentIndex: beforeIndex,
      message:
        `控台 ${consoleId} 接班（任期 epoch=${this.state.epoch}），` +
        `当前字幕保留在第 ${beforeIndex + 1} 句；${previous ? `原控台 ${previous} ` : ''}未生效指令作废`,
    });
    this.emit('change', this.publicState());

    return {
      status: 200,
      body: {
        ok: true,
        changed: true,
        consoleId,
        activeConsole: this.state.activeConsole,
        epoch: this.state.epoch,
        revision: this.state.revision,
        currentIndex: this.state.currentIndex,
        current: this.currentLine(),
        message: '接班成功，当前字幕保持不变。',
      },
    };
  }

  // ---------- 指令（幂等 + 围栏 + 先存后播） ----------

  /**
   * 指令收尾事务：把“候选状态（上屏位置等）+ 本指令回执”放进同一快照原子落盘。
   * - 落盘成功后才提交内存、写审计、广播 change（投影此时才换句）；
   * - 生效指令若落盘失败：返回 503 PERSIST_FAILED，不提交状态、不绑定指令号、
   *   不广播 —— 投影留在原句，之后可用同一 commandId 按当时当班/任期重新处理；
   * - 4xx/409 拒绝回执不落盘失败时仍返回原拒绝结果，并保留在内存 outcomes 中，
   *   后续任意一次成功落盘会把它一并持久化。
   */
  #finishCommand({ commandId, status, body, nextState = null, auditEntry = null }) {
    const candidateOutcomes = new Map(this.outcomes);
    if (commandId) {
      candidateOutcomes.set(commandId, { status, body: clone(body) });
      // 沿用现有保留规则：最多 MAX_OUTCOMES 条，FIFO 淘汰最旧记录。
      while (candidateOutcomes.size > MAX_OUTCOMES) {
        candidateOutcomes.delete(candidateOutcomes.keys().next().value);
      }
    }

    let writeError = null;
    if (this.dataFile) {
      try {
        this.persistNow({
          state: nextState ?? this.state,
          outcomes: candidateOutcomes,
        });
      } catch (err) {
        writeError = err;
      }
    }

    if (writeError && status < 400) {
      // 生效指令未能保存 => 对演出而言“本次未生效”。
      // 关键：不替换 this.state、不写入 this.outcomes、不发 change。
      const failBody = {
        ok: false,
        code: 'PERSIST_FAILED',
        retryable: true,
        effective: false,
        persisted: false,
        didNotApply: true,
        commandId: commandId ?? null,
        action: body.action,
        verb: body.verb,
        message:
          `数据文件写入失败（${writeError.code || 'WRITE_ERROR'}），` +
          `本次「${body.verb || body.action || '指令'}」未生效，投影仍停在第 ${this.state.currentIndex + 1} 句；` +
          '写入恢复后可直接用原指令号重试。',
        causeCode: writeError.code || undefined,
        // 明确告诉控台：服务端权威位置仍是落盘的旧位置。
        currentIndex: this.state.currentIndex,
        current: this.currentLine(),
        revision: this.state.revision,
        cueNonce: this.state.cueNonce,
        epoch: this.state.epoch,
        activeConsole: this.state.activeConsole,
      };
      this.addAudit({
        kind: 'persist-error',
        commandId,
        consoleId: body.consoleId,
        code: 'PERSIST_FAILED',
        message: `写入失败：指令 ${shortId(commandId)} 本次未生效，位置保持第 ${this.state.currentIndex + 1} 句，未保存回执`,
      });
      return { status: 503, body: failBody, replay: false, persistFailed: true };
    }

    // 落盘成功（或纯内存模式 / 拒绝回执）=> 提交内存。
    const previousRevision = this.state.revision;
    if (nextState) this.state = nextState;
    if (commandId) this.outcomes = candidateOutcomes;

    if (auditEntry) this.addAudit(auditEntry);

    // 只有权威 revision 前进（真正切句/重播）才广播 state；边界 no-op 不广播，
    // 与旧实现 “advanced 才 #changed” 的行为保持一致。
    const stateChanged = !!nextState && nextState.revision !== previousRevision;
    if (stateChanged) this.emit('change', this.publicState());

    return { status, body, replay: false };
  }

  dispatchCommand(raw = {}) {
    const commandId = normalizeCommandId(
      raw.commandId ?? raw.requestId ?? raw.command_id ?? raw.id ?? raw.idempotencyKey,
    );

    // 1) 同一指令号：无条件返回首次处理结果（成功或作废失败都一样）。
    //    能进 outcomes 的都是“已保存/已确认”的回执；落盘失败的指令不会占号。
    if (commandId && this.outcomes.has(commandId)) {
      const original = this.outcomes.get(commandId);
      this.addAudit({
        kind: 'replay',
        commandId,
        consoleId: normalizeConsoleId(raw.console ?? raw.consoleId ?? raw.who),
        httpStatus: original.status,
        message: `指令 ${shortId(commandId)} 同号重发，返回首次处理结果（HTTP ${original.status}），不重复执行`,
      });
      return { status: original.status, body: clone(original.body), replay: true };
    }

    const reject = (status, code, message, extra = {}, auditEntry = null) => {
      const body = {
        ok: false,
        code,
        message,
        ...(commandId ? { commandId } : {}),
        ...extra,
      };
      return this.#finishCommand({ commandId, status, body, auditEntry });
    };

    const consoleId = normalizeConsoleId(raw.console ?? raw.consoleId ?? raw.who);
    if (!consoleId) {
      return reject(400, 'INVALID_CONSOLE', '缺少有效的控台编号（console=A|B）。');
    }

    const action = String(raw.action ?? raw.type ?? raw.cmd ?? '').toLowerCase();
    const allowed = ['next', 'prev', 'previous', 'goto', 'replay'];
    if (!allowed.includes(action)) {
      return reject(400, 'INVALID_ACTION', '未知指令，action 应为 next / prev / goto(replay)。');
    }

    let targetIndex = null;
    if (action === 'goto' || action === 'replay') {
      targetIndex = Number(raw.index ?? raw.line ?? raw.at);
      if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= this.state.script.length) {
        return reject(
          400,
          'INVALID_INDEX',
          `选句序号无效，应为 0..${this.state.script.length - 1} 的整数。`,
        );
      }
    }

    // 2) 当班校验：非当班控台的新指令一律作废并记录原结果。
    if (this.state.activeConsole !== consoleId) {
      const body = {
        voided: true,
        code: 'NOT_ON_DUTY',
        message: `控台 ${consoleId} 已不在当班（当前当班：${this.state.activeConsole}），该指令未生效并已作废；重发也不会执行。`,
        activeConsole: this.state.activeConsole,
        currentEpoch: this.state.epoch,
        currentIndex: this.state.currentIndex,
      };
      return reject(409, body.code, body.message, body, {
        kind: 'void',
        commandId,
        consoleId,
        code: body.code,
        message: `作废 ${consoleId} 台指令 ${shortId(commandId)}：非当班控台`,
      });
    }

    // 3) 任期围栏：携带的 epoch 落后于当前任期 => 旧指令永久作废
    //    （哪怕该控台后来再次接班，当前 epoch 只会更大）。
    const epoch = normalizeEpoch(raw.epoch ?? raw.term ?? raw.fencingToken);
    if (Number.isNaN(epoch)) {
      return reject(400, 'INVALID_EPOCH', 'epoch 必须是非负整数。');
    }
    if (epoch !== null && epoch < this.state.epoch) {
      const extra = {
        voided: true,
        code: 'STALE_EPOCH',
        issuedEpoch: epoch,
        currentEpoch: this.state.epoch,
        currentIndex: this.state.currentIndex,
        message:
          `指令来自旧任期 epoch=${epoch}，当前任期 epoch=${this.state.epoch}；` +
          '这是交班时未生效的旧指令，已永久作废，即使原控台再次接班也不能执行。',
      };
      return reject(409, extra.code, extra.message, extra, {
        kind: 'void',
        commandId,
        consoleId,
        code: extra.code,
        epoch,
        message: `作废 ${consoleId} 台旧任期指令 ${shortId(commandId)}：epoch ${epoch} < ${this.state.epoch}`,
      });
    }

    // 4) 在状态副本上规划真正的效果；落盘成功后副本才成为权威状态。
    const next = clone(this.state);
    const previousIndex = next.currentIndex;
    let advanced = false;
    let atEnd = false;
    let replayed = false;

    if (action === 'next') {
      if (next.currentIndex < next.script.length - 1) {
        next.currentIndex += 1;
        advanced = true;
      } else {
        atEnd = true;
      }
    } else if (action === 'prev' || action === 'previous') {
      if (next.currentIndex > 0) {
        next.currentIndex -= 1;
        advanced = true;
      } else {
        atEnd = true; // 已在第一句
      }
    } else {
      // goto / replay：允许点同一句“重播”，通过 cueNonce 让投影重新播放动效。
      replayed = targetIndex === next.currentIndex;
      next.currentIndex = targetIndex;
      advanced = true;
    }

    if (advanced) {
      next.revision += 1;
      next.cueNonce += 1;
    }

    const verb =
      action === 'next'
        ? '切下一句'
        : action === 'prev' || action === 'previous'
          ? '上一句'
          : replayed
            ? '重播本句'
            : '选句跳转';

    const body = {
      ok: true,
      commandId,
      action,
      consoleId,
      verb,
      advanced,
      atEnd,
      replayed,
      fromIndex: previousIndex,
      currentIndex: next.currentIndex,
      current: this.currentLine(next),
      revision: next.revision,
      cueNonce: next.cueNonce,
      epoch: next.epoch,
      activeConsole: next.activeConsole,
    };

    const auditEntry = {
      kind: 'command',
      commandId,
      consoleId,
      action,
      currentIndex: next.currentIndex,
      revision: next.revision,
      message: atEnd && !advanced
        ? `${verb}：已在边界，位置不变（第 ${next.currentIndex + 1} 句）`
        : `${verb} → 第 ${next.currentIndex + 1} 句`,
    };

    return this.#finishCommand({ commandId, status: 200, body, nextState: next, auditEntry });
  }

  // ---------- 重置（演示 / 测试） ----------

  reset() {
    // revision / cueNonce 必须继续单调递增：长连接的投影页靠 revision 丢弃迟到消息，
    // 若重置把版本号拨回 1，老投影会把重置快照误判为旧消息而拒绝。
    const next = freshState();
    next.revision = this.state.revision + 1;
    next.cueNonce = this.state.cueNonce + 1;

    // 重置会清空 outcomes：同样先落盘（空回执表）成功后再提交。
    try {
      this.persistNow({ state: next, outcomes: new Map() });
    } catch (err) {
      return {
        status: 503,
        body: {
          ok: false,
          code: 'PERSIST_FAILED',
          retryable: true,
          persisted: false,
          message: `数据文件写入失败（${err.code || 'WRITE_ERROR'}），重置未生效：${err.message}`,
        },
      };
    }

    this.state = next;
    this.outcomes.clear();
    this.audit = [];
    this.addAudit({ kind: 'reset', message: '系统已重置为内置示例台词，幂等记录已清空' });
    this.emit('change', this.publicState());
    return { status: 200, body: { ok: true, ...this.publicState() } };
  }
}

function shortId(id) {
  if (!id) return '(无指令号)';
  return id.length > 10 ? `${id.slice(0, 8)}…` : id;
}
